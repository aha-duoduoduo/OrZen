# 目录说明

```text
OrZen/
├─ Host/          每台主机上运行的 Host：Agent 适配层、对话库、扩展
├─ OrZenKit/      App 用的 Swift 包：Host 协议、连接、Markdown 分块、对话行规则
├─ OrZenShared/   编进 Mac App 的共用源文件：模型、排版、设计规范、输入框顶部的请求
├─ OrZenMac/      Mac App
├─ OrZenVoice/    语音输入：按住输入框说话，由客户端直连识别（内置端侧 / OpenAI 格式 / 自定义）
├─ Tunnel/        设备之间的隧道（Go）
├─ Plugins/       可以放进 Host 的本地扩展
├─ Brand/         标志的源文件与生成脚本（见 docs/brand.md）
├─ Config/       identity.xcconfig：App 与 Host 的身份：团队、包标识、App 组、名字、链接前缀、App 与 Host 的文件夹、Host 端口、推送服务地址、更新地址；Xcode、Host、脚本都从这里读
├─ project.yml    XcodeGen 工程源文件：Mac App（生成 OrZen.xcodeproj）；共用的设置在 project-base.yml，工程设置取自 Config/identity.xcconfig
├─ README.md      首页（英文），README.zh-CN.md 是中文的
├─ LICENSE        MIT；CONTRIBUTING.md 贡献说明；TRADEMARKS.md 名字与标志的使用
├─ scripts/       测试、构建与检查的脚本
└─ docs/          设计文档；docs/images/readme/ 是首页的配图（中英文各一套）
```

## Host

详见 [Host](docs/host.md)。

- `Host/src/main.ts`、`app.ts`、`config.ts`：进程入口（选择 Agent 与扩展）、内核组装、环境变量；启动方传入父进程 ID（`ORZEN_PARENT_PID`）时，父进程退出后 Host 一起退出。
- `Host/src/contracts/`：记录与条目种类、适配器接口、扩展接口的类型，以及两边共用的错误、媒体类型、远程通道与按行收发 JSON 的子进程（`line-process.ts`：Codex 的 app server、Pi 的 RPC、UCU 与隧道共用，只按 LF 分行）；适配器与扩展只依赖这里。
- `Host/src/contracts/language.ts`：Host 自己的文字按语言换成英文：连接按 `hello.language` 在发出时换，推送扩展给推送服务附上英文；`english.ts` 是英文表。见 [docs/host-language.md](docs/host-language.md)。
- `Host/src/contracts/mac-apps.ts`：按包标识找 Mac App（应用程序文件夹，再问 Spotlight）；`ORZEN_APP_FOLDERS` 让测试主机只看给它的文件夹。
- `Host/src/contracts/ucu.ts`：找 `ucu` 命令：先用源码安装留下的 `~/.local/bin/ucu`，没有就按包标识 `com.infinite-explorations.UCU` 找 UCU.app，用它里面的 `Contents/MacOS/ucu`（下载版）。识别 UCU 和“UCU 请求”扩展都用它。
- `Host/src/contracts/request-choices.ts`：扩展自己的按钮里，“拒绝”和“允许得最少”的那一对（UCU 操作 App 是“不允许”和“允许本次会话”）；手机通知和实时活动上的允许、拒绝按它换成那个按钮。
- `Host/src/store/`：SQLite 表结构与读写，唯一编写 SQL 的地方；每行保存完整记录的 JSON，每次写入带同一个递增序号，提交后按组推送。`database.ts` 建表与迁移，`store.ts` 查询与事务，`writer.ts` 一次事务里的写入（各表的列、盖序号、收集改动），`sections.ts` 把对话切成段并记着每段的概况（只是索引，可重建），`section-shape.ts` 一段大约显示什么（给 App 估计高度），`unused-attachments.ts` 在单独线程里找没人用的附件。
- `Host/src/core/`：状态转换（`transitions/`，按记录种类分文件，唯一修改状态的地方）、对话服务、单个对话的运行器、任务执行器、扩展加载与钩子；`extensions.ts` 加载与注册扩展，`host-api.ts` 是扩展拿到的接口；`agent-options.ts` 各 Agent 的状态与适配器声明的选项（保存、检查、交给适配器），`settings.ts` 是它与扩展的设置共用的取值、给 App 的说明与检查；`sessions.ts` 删除对话、把对话移到别的文件夹（`ConversationPlaces`），各 Agent 自己的原生会话跟着走：删除对话时删掉、移动对话时移过去；`cut-turns.ts` 记着被重启打断的轮次，没有别的一轮接着做时通知等它的一方；`titles.ts` 从第一条消息取标题；`service.ts` 是运行中的对话操作：发送、停止、修改设置、排队、回退，回答请求在 `requests.ts`（`ConversationRequests`），回退的原生分支、从某一轮分支与导入会话在 `branching.ts`（`ConversationBranches`），`repository.ts` 认出工作目录所在的 git worktree 属于哪个仓库（对话的 `project`，侧栏把它列在那个仓库的项目下）。`model-choice.ts` 是 OpenCode、DeepSeek 哪些模型列给 App、按什么顺序和备注名、默认用哪个（只存在 Host 里，不动这两家自己的配置；见 [docs/host.md](docs/host.md)），`renamed-models.ts` 是模型改名后改写用过它的对话与轮次，`compaction.ts` 是对话在哪里压缩（项目的协调者更早压缩）与压缩命令的识别，`Host/src/agents/compaction.ts` 是各 Agent 共用的“协调者的压缩点”选项与 Claude Code 的压缩窗口（[docs/compaction.md](docs/compaction.md)）。
- `Host/src/server/`：HTTP（健康检查、附件、MCP 入口）、WebSocket 连接、协议方法、对外格式（截断长文字）；`updates.ts` 是 Host 一侧的启动器协议：报告“准备好了”并等确认（之前 HTTP 与 WebSocket 回 503），`host.update` 暂存新版本并请启动器切换，`hello.update` 读启动器记下的最近一次结果；`version.ts` 是 Host 的版本与构建它的提交（`build.json`，没有时读 Git），暂存脚本与发给别的主机的源码包都用它。`workspace/`：附件存储。
- `Host/src/agents/`：适配器。`claude/` 为 Claude Code，经 Agent SDK 运行（`driver.ts` 驱动，`session.ts` 会话，`mapping.ts` 把 SDK 的消息转成条目（工具参数边生成边读，`partial-input.ts` 取出已完整的字段，文件路径一到就交出），`joined.ts` 是加入运行中一轮的消息：怎样送达、把挡路的操作转到后台或中断并说明原因，`turn-end.ts` 判断一轮怎样结束、失败归类与每轮用量，`running-usage.ts` 是运行中一轮到目前为止的用量，`limits.ts` 是套餐额度、Fable 窗口、额外用量与额度重置），`codex/` 为 Codex（Host 启动的 `codex app-server`；`limits.ts` 是账户额度、积分、额度重置与额度用尽后何时恢复），`acp/` 为 ACP 通用适配器（`flavor.ts` 是个别 Agent 自己的做法，`exit.ts` 是程序自己退出时给用户看的原因和错误输出的清理，`antigravity.ts` 是 Antigravity：找 `agy`、插话、提问、步骤清单、对话说明、要验证账号、更新，`antigravity-quota.ts` 用它无界面模式的 `/usage` 读额度；`opencode.ts` 是 OpenCode：找 `opencode`、两个模式和完全放开、更新，`opencode-usage.ts` 用它登录的密钥读 Go 订阅的用量，`opencode-config.ts` 是它的 MCP（全局配置的 `mcp`）与 Skill 文件夹；`deepseek.ts` 是 DeepSeek Harness：找 `dsh`、按工具名归类、没有模式时的完全放开、更新，`deepseek-home.ts` 是它的家目录和它实际用的服务地址（与它自己的先后次序一致），`deepseek-balance.ts` 只向这个地址读它所用密钥的余额，`deepseek-history.ts` 读它自己的会话文件导入，`deepseek-config.ts` 是它的 MCP（补丁文件里 MCP 客户端插件的条目，YAML 原样改写）与 Skill 文件夹；`history.ts` 是 ACP 的历史导入，`antigravity-config.ts` 是它自己的 MCP 与 Skill 位置，MCP 经 `agy mcp` 修改），`pi/` 为 Pi（RPC 模式；`extension/` 是在 Pi 进程里运行的扩展：`bridge.ts` 桥接，`background-bash.ts` 是 bash 扩展，`background-commands.ts` 是它转后台、唤醒和检查的实现，`notes.ts` 是不打断模型地把后台命令的消息交给它，`question.ts` 是提问工具，`usage.ts` 把超过模型上下文窗口的用量报数当作没有用量，`protocol.ts` 是 Host 与它们共用的常量）；`balances.ts` 是接口网关上密钥的余额（Pi 的各提供方与 DeepSeek 共用），`tools.ts` 按工具名归类、取内容块里的文字（`textParts`）与图片，`questions.ts` 是 Claude Code 与 Pi 共用的提问解析与回答写法，`process.ts` 超时、Agent 进程结束时的事件与 shell 引号，`jsonl.ts` 只按 LF 分行读取文件，`attachments.ts` 哪些附件作为图片发给 Agent、其他文件在消息里的写法，`claude/transcript.ts` 导入时自己读 Claude Code 的会话记录（跨过压缩点读完整对话），`claude/session-files.ts` 是这些记录放在哪、怎样移动与删除，`claude/mcp.ts` 是 MCP 服务的写法与受信任服务的工具前缀，`claude/remote.ts` 是给别的主机运行时才用的工具规则，各适配器的 `program.ts` 与共用的 `program.ts` 是程序的查找（`findProgram`：配置的路径、常见位置、登录环境的 PATH）与更新，`login-environment.ts` 读取登录 shell 环境。
- `Host/src/extensions/`：内置扩展。`ucu/` 把 UCU 里等用户处理的事放进对话（见 docs/host.md）；`aside/` 旁问（在对话旁边问一句，分出或新建一个子对话，权限跟着原对话）；`automation/` 额度重置后继续、重启后继续、定时与循环消息（`calendar.ts` 按本地时间算下一次，`agent-schedules.ts` 是 Agent 给自己设定时任务的工具）；`chats/` 没有项目的聊天：给 Agent 的聊天文件夹说明，聊天移到项目后整理原来的文件夹；`moves/` 对话移到别的项目或别的主机：`index.ts` 是 `move_to_project`（聊天和项目对话都能用，等这一轮结束后移动）与给 App 的 `moves.transfer`，`transfer.ts` 是主机之间搬对话（导出、逐页取记录、分块取附件和聊天文件、写入、删除原对话）；`agent-updates/` 各 Agent 程序的版本与更新（各 Agent 怎样更新在 `agents/*/program.ts`）；`pi-config/` Pi 的模型提供方与其中的模型、默认模型与扩展（`models.ts` 列出提供方的服务有的模型、按 Pi 的公开模型目录做好配置、改模型的字段，`settings.ts` 读写 Pi 的 `settings.json`（默认模型、改名））；`prompts/` 各 Agent 的提示词分层，各台主机同步（`index.ts` 方法、开会话时追加、主机之间同步与写各家文件，`layers.ts` 保存的那一份与较晚为准，`rules.ts` 规则文件按条目拆开、对照、复制与找重复；见 docs/prompts.md）；`harness-config/` 各 Harness 自己的 MCP 与 Skill（`servers.ts` 比较与家目录，`skills.ts` 扫描、分页复制、共用文件夹、Git 安装，`bundled.ts` 每次启动把 Host 自带的 Skill 装进各 Harness；各 Harness 的读写在 `agents/*/config.ts`）；`handoff/` 换 Agent 时交接上下文：`replay.ts` 选出写进原生会话的历史，`items.ts` 读记录，文字交接在 `index.ts`；`delegate/` 跨 Agent 与模型的子代理（`index.ts` 等待结果、上报与停止，`tools.ts` 给 Agent 的工具，`tasks.ts` 任务的建立、记录与子对话树，`inspect.ts` 查看任务状态，任务的工作树用 `shared/worktree.ts`）；`relay/` 对话之间协作（任何 Agent、跨项目、跨主机，对方不是子对话；`directory.ts` 按名字与旧名字找对话、列表，`messaging.ts` 发消息、马上回复、发送方那一行卡片与一轮结束时的回答，`answers.ts` 谁在等这一轮的回答、已经马上回答过谁、之后有没有接着干活，`outbox.ts` 给别的主机的回答（连不上时存着，回来后补发），`files.ts` 消息和回答附带的文件（同机复制进附件库，跨主机登记后由对方分段拉取并核对），`team.ts` 角色、发版记录与角色接班，`board.ts` 任务板（派发、改状态、完成时告知），`overview.ts` 整理成团队时读各对话的近况与归档、删除，`proposals.ts` 建议新开对话的卡片，`worktrees.ts` 对话自己的工作树，`parties.ts` 两端互相告知的内容与显示）；`memory/` 让同一项目里 Codex、Pi 的对话读写 Claude Code 的项目记忆；`usage/` 用量统计（`ledger.ts` 用量账：按小时、来源、Agent、模型、发送者累加，删除与分叉对话都不影响；`team-usage.ts` 给协调看各对话情况的 `team_usage`，`worth.ts` 折算花费，`weekly.ts` 每周额度的 1% 值多少，`checks.ts` 认出编译和测试的命令）；`limits/` 账户额度（`reads.ts` 读取的频率限制、合并与推给 App，回复带回的数字也从这里推，`on-limit.ts` 对话的额度规则：额度用完后依次换模型、用重置卡或用积分；见 [docs/limits.md](docs/limits.md)）；`idle-compaction/` 对话空闲到缓存快失效时先压缩（[docs/compaction.md](docs/compaction.md#空闲时压缩)）；`library/` 搜索（`search.ts` 按消息正文分页搜索，`excerpt.ts` 取命中处的片段）；`files/` 浏览文件夹、查看与下载对话工作目录里的文件，`files/search.ts` 按名字找项目里的文件（输入框的 @），`files/icons.ts` 找项目自己的标志，`files/icon-methods.ts` 图标的方法与工具 `set_project_icon`，`files/own-icon.ts` 检查 SVG 并放到优先位置 `.orzen/icon.svg`；`preferences/` App 共用的设置；`commands/` 记下用户用过的斜杠命令（命令列表把最近用过的排在前面）；`webhooks/` 签名后发出对话事件（任务保证送达）；`checkpoints/` 每轮开始与结束时的工作目录快照、改动与还原（`overlap.ts` 每轮开始时告诉 Agent 同一工作目录里还有哪些对话在改文件，`cleanup.ts` 每天按保留期删掉过期的快照）；`shared/` 没有入口文件，不是扩展，放扩展之间共用的代码：`pi-templates.ts` 读写 Pi 目录里的按模型模板与映射，`pi-model-prompts.ts` 是装进 Pi 扩展目录、每轮按模型套用模板的 Pi 扩展（prompts 写模板，pi-config 改提供方名时改映射），`files.ts` 整个替换文件与名称检查，`pieces.ts` 主机之间分段读取与拉取文件（搬移对话和对话互发的附件共用），`json.ts` 与键顺序无关的 JSON，`time.ts` 时区与日期，`conversations.ts` 子对话的权限继承、一轮的最后回答与可选参数，`worktree.ts` 工作树与分支的建立、合并检查与删除（委派的任务与对话共用）。内置扩展由 `src/core/loader.ts` 从目录找出，另外可以放进 `<数据目录>/extensions/`，增删改都不用重启 Host（`src/core/extension-modules.ts`），见 [docs/extensions.md](docs/extensions.md)。
- `Host/src/traces.ts`：打开 `ORZEN_TRACE` 时记录各 Agent 的原始收发。
- `Host/protocol/fixtures/`：客户端收到的消息样例，Host 与以后的 App 的测试共用。
- `Host/test/architecture.test.ts`：检查依赖方向、SQL 与状态修改的位置、单个文件的行数（App 的 Swift 由 `OrZenKit/Tests/OrZenKitTests/FileLengthTests.swift`、隧道的 Go 由 `Tunnel/length_test.go` 按同样的 700 行、例外最多 1500 行检查，测试文件不算）；`test/fixtures/` 与 `recorded.test.ts`：真实录制样例的回放；`protocol-fixtures.test.ts`：生成并比对协议样例；`fake-pi.ts`：按 Pi RPC 文档写的替身进程（也能经 Host 的工具向别的对话发消息）；`fake-claude.ts`：装了但没登录的 Claude Code，按 2.1.318 实际输出回答登录状态和消息；`fake-claude-query.ts`：替代 Agent SDK 的查询，测试说它输出什么、看它收到什么；`fake-translate.ts`：翻译插件的替身接口，界面测试用；`fake-sender.ts`：以别的对话、任务板或扩展的身份发消息的测试扩展。
- `Host/src/agents/remote/`：另一台主机上的 Claude Code：`driver.ts` 代理驱动（经主机之间的连接），`tools.ts` 在这台主机运行的文件与命令工具，`claude-choice.ts` 按设置选用本机的还是另一台主机的，`memory.ts` 把运行 Claude 的主机以前替这台记的项目记忆合进这台的（那边读取与删除在 `src/server/remote-memory.ts`）；`src/server/remote-runner.ts` 是运行 Claude Code 的一侧，`src/contracts/tunnel.ts` 是隧道程序的位置（隧道扩展与这里共用）。见 [docs/connection.md](docs/connection.md#另一台主机上的-claude-code)。
- `Host/src/server/devices.ts` 你的设备（凭证书来的，各自的令牌只存摘要），`device-sessions.ts` 设备拿证书换令牌（`/v2/session`），`invites.ts` 邀请（加密的内容存十分钟、凭链接交给第一份领取请求，同一请求断开后可重试，`/v2/invite`），见 [docs/connection.md](docs/connection.md)。
- `Host/src/server/machines/`：你的各台主机上的 Host 两两直连：`identity.ts` 主机密钥、共用密钥签的证书（主机的与客户端的）、撤销与已知主机，`network.ts` 认证、连接、分发与票据，`routes.ts` 拨号与握手；`src/contracts/machines.ts` 是给适配器与扩展的接口，`src/contracts/remote-channel.ts` 是带编号、断线补发的消息通道。见 [docs/cross-machine-conversations.md](docs/cross-machine-conversations.md)。
- `Host/src/agents/light.ts`：哪个模型是这一家又快又便宜的（起标题用），按档位名（haiku、luna、flash、mini、nano）取版本最新的，各适配器共用。
- `Host/src/core/desktop-apps.ts`：各家的 Mac 桌面 App（Claude、ChatGPT/Codex、Antigravity、OpenCode、DeepSeek Harness）和它们命令行工具的官方安装、登录命令；有 App 却没装命令行工具或没登录时，`agents.list` 和 `agents.detect` 带上 `setup`。
- `Host/src/core/folder-access.ts`：打开会话前确认 Host 读得了对话的文件夹；macOS 没允许时说明去哪里允许。
- `Host/src/core/mac-app.ts`：带着这个 Host 的 Mac App 有没有在磁盘上被换掉，换掉后让 `OrZen Host.app` 整个重新启动（见 [docs/host-in-app.md](docs/host-in-app.md#app-换掉以后)）。
- `Host/src/agents/processes.ts`：记下各 Agent 的进程，主机被强制结束后由下一个主机先结束它们（见 [docs/host-updates.md](docs/host-updates.md)）。
- `Host/src/agents/late.ts`：Antigravity、OpenCode、DeepSeek 没装时也列出、标明没装，最多每 30 秒再找一次程序，用户之后装上不用重启 Host。
- `Host/src/agents/replay.ts` 与各适配器的 `replay.ts`：把历史写成 Agent 自己的格式；`writeHistory` 是打开会话前写入历史的共同流程（写好通知、失败记日志后照常打开）。
- `Host/scripts/*-e2e.ts`：用真实 Agent 在临时端口与临时目录验证的端到端脚本，花费 Token，手动运行。`claude-e2e.ts`、`codex-e2e.ts`、`pi-e2e.ts`、`acp-e2e.ts` 各测一个 Agent 的权限、提问、Host 的 MCP 工具、插话、停止与重启后续接；`replay-e2e.ts` 换 Agent 时把历史写进原生会话；`orchestration-e2e.ts` 委派与对话互发（Claude 开一个带角色的 Codex 对话）；`branching-e2e.ts` 回退、编辑后重来、分叉与还原文件；`sessions-e2e.ts` 对话移到别的文件夹、被删除时原生会话跟着走；`features-e2e.ts` 单次生成、按目录列命令、`/compact` 与起标题、导入原生会话、运行时不睡眠、网关余额；`continues-e2e.ts` 一轮结束后等后台命令或自约唤醒；`background-e2e.ts` Pi 的命令转后台与子代理拿到最终答案；`notes-e2e.ts` Pi 后台命令的消息随工具结果送到、到期的提醒合并成一条；`remote-claude-e2e.ts` 另一台主机上的 Claude Code；`memory-machines-e2e.ts` 服务器借用 Mac 的 Claude Code 时项目记忆只有服务器上一份（Claude 写的 Pi 读到，Pi 写的 Claude 读到，Mac 上原有的合进来）；`harness-config-e2e.ts` 各 Agent 自己的配置经真实程序读到（不用登录）。`compaction-e2e.ts` 对话的压缩点交给真实 Agent、Host 发起的压缩、压缩进行中插话（`COMPACT_AGENT` 选 Agent）；`late-join-e2e.ts` 一轮最后的回答写完的一刻插话，在同一轮里得到回答（`LATE_AGENT` 选 Agent）。`titles-e2e.ts` 各家真实 Agent 自动起标题只用这一家（自己起的直接用，否则用它的便宜模型）、重新生成用哪家哪个模型。`effort-e2e.ts` Claude Code 没选强度时跑的是列表里的默认（按用户设置里的模型设置）、进行中改强度与清除后回到默认都生效，并打印 Codex 列表里的默认模型与强度。`restart-e2e.ts` 各家 Agent 运行时更新主机、再强制结束主机，同一个对话始终只有一个进程（和 `update-e2e.ts` 共用 `e2e-launcher.ts` 的临时启动器）；`borrowed-restart-e2e.ts` 重启被别的主机借用 Claude Code 的那台，看借用它的对话各种状态下的结果。`e2e-client.ts` 是它们共用的部分：`runE2E` 启动临时 Host、失败时打印日志、结束时清理，连接与配置复用 `test/helpers.ts`，另有发送并等这一轮完成、随时允许权限请求，以及各 Agent 共用的几步。`record-fixtures.ts`：录制测试样例；`install-launch-agent.sh`：安装 macOS LaunchAgent 与启动器（会停止正在运行的 Host）。
- `Host/macos/`：`OrZen Host.app`，LaunchAgent 运行它，它再运行 node 与启动器，系统权限框因此写“OrZen Host”、权限只属于它（Mac App 里面的那份写“OrZen”）；`main.c` 运行子进程并转发信号，`build-app.sh` 编译、加图标与权限说明、用 Apple Development 证书签名。
- `Host/src/identity.ts`：读身份设置（Host 目录里暂存的那份，否则仓库根目录的），给端口、Mac 上的数据文件夹与 Host 标识的默认值；暂存运行时版本时一起复制进去。
- `Host/bin/orzen-host`：启动脚本，按 `ORZEN_TOKEN`、`ORZEN_TOKEN_FILE`、macOS 钥匙串的顺序取主令牌。`Host/bin/identity.sh`：给 shell 脚本读身份设置（`identity ORZEN_HOST_ID`）。
- `Host/skills/`：Host 自带的 Skill，只放我们自己写的：`project-icon` 给项目做 OrZen 的图标。跟着 Host 安装和更新，每次启动和新装了 Harness 时装进各 Harness，这台 Mac 的正式主机还给各 Harness 接上 UCU（`extensions/harness-config/bundled.ts`）。
- `Host/launcher/launcher.ts`：启动器，launchd 与 systemd 运行它，它运行 `runtime/versions/<版本>/` 里的 Host；新版本试运行、准备好后确认、失败时回到旧版本（表结构变化时连同数据库），状态在 `runtime/state.json`。只用 Node 自带的库，不引用 Host 的代码；`--install <版本>` 供安装脚本与手动回滚使用。`Host/scripts/stage-runtime.ts`：把一个 Host 源码目录暂存成新版本（复制、在副本里安装依赖、写 `build.json` 与 `schema.json`、预检）。见 [docs/host-updates.md](docs/host-updates.md)。`Host/scripts/host-package.ts`：发布页里给 Linux 服务器的 Host 包，和“添加主机”下载的安装包同一份（[docs/connection.md](docs/connection.md#添加服务器)）。
- `Host/test/demo/`：演示主机的替身 Agent：`playbook.ts` 是共用的剧本、节奏、改文件与调用 Host 工具，`claude.ts`、`codex.ts`、`pi.ts`、`acp.ts`（Antigravity、OpenCode、DeepSeek）各按自己的协议照剧本回答；`sample.json` 是一轮用到每种步骤的剧本，改替身时拿它核对。
- `Host/test/launcher.test.ts`：用按协议写的假 Host 进程测试启动器；`test/updates.test.ts`：确认之前不服务、不运行任务；`Host/scripts/update-e2e.ts`：临时目录与端口上的更新端到端（确认与回滚）。
- 对话里的富媒体：`Host/src/extensions/media/`、`OrZenShared/Media/`、`OrZenMac/Media/`，见 [docs/rich-media.md](docs/rich-media.md)。
- `Tunnel/`：隧道（Go，[连接与部署](docs/connection.md#隧道)）：`serve.go` Host 一侧，`forward.go` App 一侧的转发（端口、客户端与连接），`paths.go` 转发的路径检查、丢包探测与什么时候改走中继，`cmd/orzen-tunnel` 命令行，`capi` 给 App 的 C 接口。`scripts/build-tunnel.sh` 构建。`Host/src/extensions/tunnel/` 在 Host 旁边运行它，`OrZenShared/Model/Tunnel.swift` 接到 App 的连接层。`install-relay.sh` 在 Linux 服务器上一行命令装自己的中继，随每个发布上传。
- `Host/scripts/install-launch-agent.sh`、`install-systemd.sh`、`install-synology.sh`：Mac、VPS、群晖的部署脚本，见 [连接与部署](docs/connection.md)。都是暂存版本、安装启动器。

## OrZenKit

- `Records.swift`、`JSONValue.swift`：Host 的记录（对话、轮次、条目、任务、附件）与推送；条目内容随种类变化，保留为通用 JSON。`AgentRecords.swift` 是 Agent 与它的模型、权限模式、命令；`MethodResults.swift` 是各方法的结果（子代理树、还原预览、文件、同步与打开、改动的补丁、共用设置）；`Limits.swift` 是账户额度；`Pairing.swift` 是邀请：链接的格式（各台主机与路线、解开内容的密钥）和加密（`InviteSeal`），见 [docs/connection.md](docs/connection.md)。
- `SettingsRecords.swift`：设置窗口读的记录：扩展与设置项、主机认得的设备、用量（合计、每天、峰值日、按模型与 Agent，几台主机合并成一份）。
- `UsageCalendar.swift`：用量日历的日期：周一开头的 7 行、按周排的列（最后一列是本周）、深浅等级、每周与累计、月份标签的位置；Host 写日子的格式（`dayFormat`）与连续天数（`streak`），用量页与“最近 7 天”共用。
- `HostConnection.swift`：一台主机的 WebSocket 连接：请求与回复按编号对应，`changes` 与 `delta` 推送交给回调，解析在后台按到达顺序进行；断开后退避重连，重连后由调用方补齐。`connectOnce` 连一次、等结果再断开（试路线、添加主机前试连）。附件经同一端口的 HTTP 上传与下载（`HostAttachments.swift`）。
- `MarkdownDocument.swift`：把整个 Markdown 文件读成块：图片留在行内，README 里写的 HTML（居中、徽章、带宽度的图片、链接、表格）按它的意思读，标题的锚点与 GitHub 相同。
- `MarkdownBlocks.swift`：把回答解析成顶层块（段落、标题、列表、引用、代码、表格、独立公式、单独成段的图片），每块在正文里是一行；列表项保留各自的段落。`MathBlocks.swift` 在 CommonMark 解析前保护代码块与行内代码之外的 LaTeX 公式（`$...$`、`\(...\)`、`$$...$$`、`\[...\]`），避开普通美元金额。`<br>` 显示成换行，其他标记原样显示。`TableChoice.swift` 把一张表的文字算成一段（一个位置就是一个数字），给出选中的是一格里的字还是哪几格，以及复制出去的样子（制表符文字、网页表格、RTF、Markdown）。
- `HeldRecords.swift`：一个对话在这台设备上持有的部分：几段内容加全部段的概况，收下取来的段与推送的变化，断开再回来时补齐，放掉不要的段；`Sections.swift` 是段与概况的格式，`TranscriptSpaces.swift` 把没持有的段排成空白行、把缺了几部分的长轮次算对。做法见 [长对话：按段存取](docs/app-architecture.md#长对话按段存取)。
- `Transcript.swift`：把条目和轮次排成对话行：你的消息、Agent 与用时、过程（运行中展开、结束后收起；按发生的顺序排，Agent 说的话照常显示，两段话之间的工具调用合成一行：运行中显示正在做的那一步，做完写做了什么，点开逐条显示；运行中发的消息排在发出的位置）、等你确认的计划（按正文排版）、回答、汇总、失败（最后一轮的失败可重试；Host 安排了额度恢复后自动继续时写出时间、可以取消）、等你处理的请求；已回退的轮次折叠为一行；不是你打的消息（别的对话、子代理、任务板、自动继续、定时消息）收起成一行来源（`Relayed.swift`），点开在左边显示全文；回答已作为消息回来的“已发给”一行不再显示；协调对话里别的对话发起的一轮整轮收进那一行，写给用户的话（`alert`）留在外面；行与行的间距在这里统一决定。一轮先由 `TurnParts` 分好类（你的消息、回答、要收起的过程、等你的请求、失败），再依次排标题行、过程、过程之后的部分；行的种类在 `TranscriptRows.swift`。这个文件只放总的规则和行距，其余按职责分在下面三个文件。
- `TranscriptExchanges.swift`：协调对话里别的对话发起的轮次：收进来源一行、连续几轮合成一行、用户插话后“回复”一行、写给用户的话；转来的消息的来源行。
- `TranscriptTurn.swift`：一轮的各部分：`TurnParts` 分类、标题行、过程展开与收起、过程之后的部分、你的消息、回答、计划和停止。
- `TranscriptSteps.swift`：步骤一行一条或几条合成一行、每一步做了什么；行内文字和路径的缩短。
- `TranscriptParts.swift`：每一步的一行怎么写、一轮之后的汇总（子代理、改动的文件）、提示与失败、输入框顶部所问请求的内容（权限的用途与改动、提问、计划，扩展的按钮、图片与说明）。
- `TranscriptParts.swift` 的步骤写法：每一步一个图标（`StepIcon`）加对象，路径只留文件名，命令去掉开头的 `cd` 与变量赋值；一组步骤按种类计数（`StepCount`，超过三种写“+ N”，失败另计）。
- `StepDetails.swift`：点开的一步显示什么：命令与输出、文件改动（Codex 的补丁，或从 Claude Code 编辑工具的输入算出，只留改动和最近一行上下文）、完整的思考与计划、子代理的任务与结果（去掉 Claude Code 的外框）、读取或生成的图片。
- `TimeText.swift`：“现在”“3 分钟”“2 分钟 8 秒”“1 小时前”等时间文字（数字与单位之间有空格；解析过的日期与“3 分钟”这类文字缓存）。
- `Attention.swift`：通知的规则：哪些变化值得告诉你、正文怎么写，以及通知带的去处（`NotificationRoute`：Host 编号、对话、事件、请求）。
- `AttentionText.swift`：通知里 Agent 写的文字去掉 Markdown 符号，算式、路径、网址和代码里的星号、下划线保留；只给通知用。
- `HostMethods.swift`：App 用到的 Host 方法（测试核对代码里调用的都在其中），Host 有同组方法却缺用到的那个时算较旧，显示“需要升级”。
- `Mentions.swift`：消息里用 @ 提到的文件（`@path` 或 `@"带空格的路径"`），输入框标出底色、你的消息里画成代码样式。
- `Media.swift`：回答里的媒体：按名字或类型认出图片、视频、音频、PDF、网页，Host 留的副本。
- `SubagentTranscript.swift`：Agent 自己的子代理当作一个对话来读：任务是第一条消息，接着是它的步骤和它说的话。
- `ConversationList.swift`：本地缓存里对话列表的二进制格式，两万个对话解码约 7 毫秒；字段与 `Conversation` 一一对应，测试检查字段数，改了字段就换版本号。
- `Tests/`：解析 Host 的协议样例（App 读的每一份）、对话行规则、Markdown、时间与 @ 文字、用量。

## OrZenMac

模型、排版、设计规范、输入框顶部的请求与 App 图标在 `OrZenShared/`（见下一节）；这里是 Mac 自己的部分。`Model/LaunchProbe.swift` 是 `-OrZenLaunchProbe`，`Model/AppModel+Sidebar.swift` 是按侧边栏顺序切换对话、在行内改名（`ProjectRef`）与 ⌘↩ 允许当前请求，`Design/GlyphView.swift` 是状态图标的 AppKit 视图，`Transcript/TranscriptTextView.swift` 是正文的文字视图（选择、查找标记、右键菜单）。

- `App/AppDelegate.swift`：App 的入口（AppKit 生命周期）：创建窗口、菜单与设置窗口，第一帧之后再连接 Host；菜单与工具栏的动作，“对话”菜单作用于打开的对话。
- `App/SettingsWindow.swift`：设置窗口：主窗口的子窗口（总在主窗口之上，主窗口全屏时在同一个空间；拖动时暂时解除，松开后挂回），固定大小（系统不平铺），每次在主窗口正中打开。
- `App/MainMenu.swift`：菜单栏（⌘N、⌘K、⌘F 查找、⌘G 下一个、⌘↩ 允许当前请求、⌘. 停止、⌃⌘S 边栏、对话的重命名置顶归档删除），系统补的项目（窗口排列、听写、表情）随中文显示。
- `App/Notifier.swift`：你没在看 OrZen 时，本机或其他主机上的对话等你处理、一轮结束，发系统通知（写什么由 OrZenKit 的 `Attention` 决定），点开即打开那台主机上的对话；Dock 图标显示等你处理的对话数；系统不允许发通知时侧边栏底部显示提示。
- `Window/MainWindow.swift`：主窗口本身：顶部一行没有按钮的地方双击，按系统设置“连按窗口标题栏”缩放、最小化或不动（标题栏收不到那里的点击）。
- `Window/MainWindowController.swift`（全屏时标题栏随菜单栏滑下、退出全屏回到原来的框在 `Window/MainWindowFullScreen.swift`）：主窗口：`NSSplitViewController` 的侧边栏与详情（两栏都是普通的一栏，各自画），浮在详情上的卡片（`Cards/`），侧边栏与卡片的开关（“显示”菜单按状态写显示或隐藏，另有上一张、下一张卡片与新的旁问），回答里的链接去哪里打开（卡片上预览或外部），正文让开卡片，进出全屏的自定义转场（窗口逐帧变大小、红绿灯淡出淡入、边栏开关让出或占用红绿灯的位置、全屏时隐藏系统工具栏、滑下的红绿灯横条出现时顶部一行淡出），窗口位置自己恢复（AppKit 自带的恢复会把其他显示器上的窗口拉回主屏），⌘K 浮层（对齐对话列）、出错提示。
- `Window/WindowGround.swift`：窗口的磨砂底（窗口背后的桌面模糊后压暗）；进出全屏时自己画圆角（与窗口大小一起在系统圆角和直角之间过渡），进入全屏时铺一层桌面图片的磨砂替身，盖住全屏空间还是黑色的那段时间。
- `Window/DesktopPicture.swift`：在后台读屏幕的桌面图片（跟随外观的动态图片取浅色或深色那张、按填充或适合摆放），给全屏转场的替身用。
- `Design/PixelFaceView.swift`：子代理的头像（`PixelFace`），运行中跟着共用的时钟动。
- `Design/StateDotView.swift`：对话状态的圆点（`StateDot`，AppKit 与 SwiftUI），侧边栏、⌘K、新对话页与子代理列表用它。
- `Design/BarButton.swift`：顶部一行与查看器的符号按钮（悬停时浅色方块）。`Design/MediaInk.swift`：媒体查看器与视频上的颜色（图片上的白字与暗底，与 App 外观无关）和压暗的玻璃。
- `Media/`：查看器 `MediaViewer.swift`（从点开的图片放大打开、前后翻、控件静止时隐去），按钮在 `MediaViewerActions.swift`，左右箭头与底部缩略图条在 `MediaStrip.swift`，图片与 PDF 页在 `MediaPages.swift`，视频与它的控件在 `VideoStage.swift`，正文里的媒体行在 `MediaCells.swift`；`MediaOutward.swift` 是拷贝到剪贴板、在外部打开。
- `Window/ZoomHUD.swift`：调字号时出现的百分比小条（和输入框同一种材质的胶囊，不是 100% 时带“恢复默认”），放在顶部一行、对话一栏的正中（`TopBar` 摆放），指针停在上面时不消失。
- `Model/AppLanguage.swift`：App 的语言（跟随系统、简体中文、English），存在 App 自己的偏好里；改了要重新打开，设置里的“重新打开”带着原来的启动参数打开新的一份。
- `Window/TopBar.swift`：窗口顶部一行，由 App 自己画：标题前的边栏开关（在对话一栏的左边缘，随侧边栏滑动；侧边栏收起时，窗口模式在红绿灯之后，全屏时靠左边缘、与卡片开关对称，进出全屏时随转场移动）、标题与来源（子代理、分支；标题由 `Design/TitleLine.swift` 画，模型起的标题换上时与侧边栏同样逐字从模糊变清晰）、对话的位置（项目有标志时显示标志）、扩展状态（`ConversationControls`）、卡片的开关（画成一叠向右上错开的卡片）；系统工具栏是空的，只让标题栏有这一行的高度。
- `Window/OpenWith.swift`：本机对话的文件夹可以用哪些 App 打开（装了的编辑器、终端与访达），用哪个在设置的“通用”里选，⌘O 用它打开；回答里的网页在浏览器打开；文件链接由预览卡片打开，卡片读不到的才按行号交给编辑器。
- `Cards/CardStack.swift`：卡片：浮在对话右侧、上方，每样东西一张（旁问与子代理的列表、每个旁问、每个预览的页面或文件；列表里的每个旁问和子代理自动有一张，排在列表后面、和列表同样的顺序，问过的旁问和子代理不能关，跟着列表出现和删掉），叠在一起时后面的卡片向右上露出边，越往后越暗，最多露 3 张；每个对话有自己的一叠（App 运行期间保留，内容多的只留最近 8 个对话的）。整叠的顺序不变：触控板横向滑动、⌥⌘← ⌥⌘→ 转一张，点后面卡片露出的边、清单里的一个子代理或平铺后点一张，整叠转到那张（排在它前面的依次挪到最后）；拖前卡的左边与下边改大小，所有卡片共用（存在 `orzen.cards.size`，高度 0 表示到窗口底部）。出现、收起、新开、关闭、换张都有动画，换张时卡片先从叠里摆出去、中途再换上下层。告诉主窗口卡片从哪里开始，正文据此让开。每个对话有哪些卡片在 `Cards/CardDecks.swift`（新建一叠时只有列表、显示时把上次打开的旁问或列表转到最前、离开时只剩列表的一叠直接丢掉、只留最近 8 个、卡片叠显示时跟着子代理增减卡片）；卡片移动时抬起与逐帧挖空在 `Cards/CardCutouts.swift`。每种卡片内容都要说明到最前面时跟着哪个对话（没有默认实现，漏写编不过）。
- `Cards/CardStackInput.swift`：卡片上的指针与触控板：拖前卡的左边与下边改大小、后面的卡片在指针下抬起、横向滑动换张（前卡往扔的方向移出这一叠，再钻到其他卡片下面插到最后）；卡片所在的那层视图（只有卡片与可拖的边接收点击，其余穿到对话）。
- `Cards/CardTiles.swift`：平铺：顶部一行的平铺按钮把这一叠全部缩小排开，子代理列表在第一个，其余按开始或提问的时间从新到旧，房间够宽两列、窄时一列，放不下时上下滚动（超出的部分在顶部一行下方裁掉）；卡片按原大小排版、整体缩小显示；点一张回到叠放，它在最前。
- `Cards/Card.swift`：卡片的种类、卡片内容要给的东西（标志、标题、标题后的数字、标题栏按钮、变化通知、关闭时的清理），一个对话的一叠。
- `Cards/CardView.swift`：一张卡片：自己的磨砂底（与窗口底一样取窗口后面的桌面，所以下面的正文不透出来）加一层浅色填充、标题栏（标志、标题、操作按钮、新的旁问、关闭）、内容区；在后面时只画露出的边（挖掉前一张挡住的部分）、不画磨砂与阴影，省掉窗口服务器的模糊开销，移动时才临时带上（阴影先淡出，再去掉磨砂）；平铺时按原大小排版、整体缩小显示，点哪里都是选中它。
- `Cards/CardMotion.swift`：卡片的动画：从当前显示的位置起算的弹簧移动（叠加在最终位置上，半路再动也连贯，大小变化时一起缩放）、经过中间点的摆动、AppKit 的淡入淡出（只认最后一次）、缩放。
- `Cards/SubagentCard.swift`：子代理的对话放在卡片上，按对话一样排版；只在卡片上看，不到主区域打开（主区域留给它所属的对话）。标题行是会动的头像与 Agent 给的标题，后面是 Harness 图标与思考强度，都取自子代理清单。Host 自己跑的子代理（如 Pi 委派的）是独立对话，卡片下方有输入框（`CardComposer`），和手机一样能接着发消息、运行中停止、处理它的请求；Agent 自己的子代理（Claude Code、Codex 的）只读。
- `Cards/CardComposer.swift`：卡片上的输入框，旁问与子代理共用：输入、发送，运行中且没写字时是停止，Agent 的授权与提问显示在框的顶部（`RequestPanel`），写字发送就是带着这句话拒绝。
- `Cards/AsideCard.swift`：旁问卡片（像 Claude Code 的 /btw）：一张卡片一个旁问，对所在的对话问一句，回答逐字出现；第一问带上对话的上下文（Host 的 `aside.ask` 从最近结束的一轮分出；还没有结束的一轮时从空白开始），权限跟着主对话；之后的问题是追问，卡片标题栏的加号开一张新的，“在主区域打开”看它的全部内容。旁问是原对话的子对话，侧栏、搜索、首页与通知都不显示。正文选中文字后右键“引用并旁问”。问答用主对话的排版（`TranscriptController`，只显示旁问自己的回合）。问题框是共用的卡片输入框（`CardComposer`），Agent 要的授权、提问显示在它顶部。卡片标题是“旁问：主对话的标题”（跟着主对话改名）；旁问有了自己的标题（被重命名，或在主区域打开后重新生成）就显示它自己的（`AsideQuestion.name`）。
- `Cards/PreviewCard.swift`、`Model/PreviewResource.swift`：预览卡片，一个页面或文件一张：网页（WebKit，数据与浏览器分开）、HTML、Markdown（`DocumentView`）、图片与 PDF（Quick Look）、文本（按语言着色，可跳到行）、一轮里某个文件的改动（点改动文件列表的一行，`DiffLink` 链接，经 Host 的 `checkpoints.diff` 读取）。回答里（正文、列表、引用、表格）指向文件的链接都在这里打开，本机的直接读，其他主机上的经那台主机的 Host 读成副本（关闭卡片或启动时删除）；文本打开到链接写的行，放在上方、前面留三行、用查找的颜色标亮；文件的文本左边有行号（`Cards/LineNumbers.swift`），长行在原地换行、续行不编号，文字在卡片圆角上方结束。网页去浏览器，链接的右键菜单可以“在右侧预览”。
- `Cards/DocumentView.swift`：Markdown 文件在卡片上的显示：图片的附件、点开进查看器、链接与锚点；排版本身在 `OrZenShared/Transcript/DocumentText.swift`。表格用 `NSTextTable`。
- `Cards/SourceEditor.swift`：卡片上改文本文件的源码（保存规则在 `OrZenShared/Model/FileEditing.swift`）、文件被改动时问保留哪边。
- `Window/AfterFrame.swift`：等这一帧提交之后再做的事（窗口标题、写设置、隐藏已经看不见的正文、预排正文的下一段）：默认等主窗口所在屏幕的第二个刷新回调，在刷新回调里做的事随那一帧提交，等一个就够；macOS 27 的帧在主队列之后才提交，`DispatchQueue.main.async` 不够晚。
- `Window/WindowState.swift`：主窗口自己的状态，由窗口创建后交给各部分：侧边栏里 ⌘、⇧ 选中的行、正在改名的对话或项目、指针停留的行，⌘K 浮层与别的主机的文件夹浮层是否打开，对话打开后要查找的词。
- `Window/DetailController.swift`（选中文字的翻译与引用在 `Window/DetailTranslation.swift`）：详情区：正文或新对话页、浮在底部的输入框与命令列表、查找条；文字在标题下与输入框上方用遮罩淡出；最近 6 个对话的正文创建后保留，切回时只需显示；指针停留在侧边栏某行时提前创建它的正文（最多 2 个、先被替换；侧边栏滚动时掠过的行不算停留；正在显示和正在打开的正文从不关闭）。
- `Window/FindBar.swift`：对话内查找条：结果数与当前一个、上一个与下一个。
- `Cards/AgentsCard.swift`：旁问与子代理的列表卡片（每一叠都有，不能关）：对话的旁问、子代理与 Agent 自带的子代理（Codex 的等待、发消息等协作调用不算；已回退那一轮的不列），顺序见 `Model/Subagents.swift`，旁问在头像的位置画旁问图标，子代理写会动的头像、标题与状态，标题下面是 Harness 图标、模型、思考强度与时间，再下面是最后说的话（Agent 自带的子代理：模型取它消息里记录的，没有时取调用时指定的；强度只在调用时指定了才有）；点一行整叠转到它的卡片，停止、合并分支、删除工作树、全部停止。清单由卡片叠跟着（`SubagentList`）交给它。
- `Model/FirstLaunch.swift`：首次启动的步骤（开场时等本机 Host 装好、没有共用密钥时问“这是第一台设备”还是“用已有设备的邀请加入”（粘贴或打开邀请链接，等待时钥匙串同步过来就跳过）、有某家桌面 App 却缺它的命令行工具时列出安装和登录命令（每两秒再查，装好登录好就打对勾）、识别装了的 Agent 和 UCU、问是否导入已有对话、完成），没设置过的 Mac 才走（没完成过首次启动，也没有本机 Host 的对话缓存）；界面在 `Views/FirstLaunchView.swift`（单独的小窗口，图标从中间移到上方，导入这一步 Agent 图标不动、问题和个数浮现）。`Views/HarnessSetupRow.swift`：这一步的一行（图标、名字、命令和拷贝按钮，完成后是对勾）和标题下问号展开的一句说明，设置的 Harness 页最上面用同样的行和说明。`Model/UCUInstall.swift`：勾了“安装 UCU”时下载、校验（包标识、团队签名、公证）、保留签名解压到“应用程序”或用户自己的“应用程序”，按包标识认，点“开始”时打开一次；每次启动时把低于 0.2.0 的已装 UCU 换成最新版（先校验、停它的后台服务、原子对换，常驻菜单栏的再打开）。
- `Model/LocalHost.swift`：本机 Host 的地址与令牌；令牌经 `/usr/bin/security` 读钥匙串，不弹授权。
- `Model/MotionProbe.swift`：`-OrZenMotionProbe`：App 自己调整窗口大小、收起展开侧边栏、切换对话，记下主线程每轮耗时与帧到达时间（`scripts/mac-motion.sh` 汇总），每一轮与每次切换也记成系统日志的区间，Time Profiler 的录制可以按它切片；`-OrZenMotionRest <秒>` 改每次点击前停留多久；加上 `-OrZenMotionRecord <秒>` 只记录，由外面的工具（`scripts/mac-scroll.swift`）操作。`-OrZenExpandSteps` 展开所有轮次的过程，用来测量最长的正文。
- `Design/CapsuleChoice.swift`：几个选项里选一个的胶囊轨道（选中项滑动）：新对话页与设置里选主机、导入旧会话时选 Agent；新对话页的主机一行放不下时折到下一行。
- `Design/SheetSurface.swift`：表单的底（与设置卡片同样的内边距、App 自己的中性底色）。
- `Design/WindowPanel.swift`：离窗口边 8 点、圆角与窗口同心的底板：侧栏（`MaterialView`）和设置窗口的导航都用它；窗口圆角也在这里读（macOS 26 和 27 的读法不同）。
- `Design/MaterialView.swift`：正文区、侧栏、输入框、子代理卡片与设置窗口共用的材质面：系统玻璃或磨砂，上面盖一层近黑色（深色外观）或近白色（浅色外观），内容放在上面。`Design/MaterialTuning.swift`：这些参数，深色与浅色分开存在本机设置里，在 设置 › 材质（`Views/MaterialSettings.swift`）里现场调。
- `Design/Controls.swift`：AppKit 小控件：单行文字（与 SwiftUI 同样的像素对齐，测量结果缓存）、SF Symbol 着色与缓存（`SymbolView`）、悬停、画成按钮的视图（`PressView`：松开在范围内或 VoiceOver 按下时动作）、圆角填充（`FillView`）、圆按钮、弹出菜单的标签（悬停时浅底变亮，不画箭头）、用量双圈（内圈 5 小时、外圈每周，弧长是剩余，像电量一样减少，用完的一圈整圈变红，不写数字）、渐隐、会转动的展开箭头。
- `Transcript/`：对话正文。`TranscriptController.swift` 是 `NSTableView` 控制器（回答改写成另一种语言在 `TranscriptTranslation.swift`），行的状态与构建在共用的 `TranscriptRows`（打开时同步构建，等窗口有了真实宽度再排，窗口还在创建时先在后台按整栏宽度排好（`EarlyBuild`）；预先准备的对话在后台构建，行视图在透明状态下按五分之一、五分之三、整屏的高度分三帧建好画好再隐藏；之后在后台构建、按差异更新、贴底跟随、历史前插不跳；位置按屏幕上的几行记住，重排后第一行还在的那行放回原处，都不在了就放到这一轮的开头，不会跳到底部；点开或收起时被点的那一行不动，内容向下展开；输入框变高、窗口变化时不跟随底部的位置也不动；对话内查找；图片到了重新量高度；滚动与位置在 `TranscriptScroll.swift`，按差异应用构建在 `TranscriptBuild.swift`，查找的命中标记在 `TranscriptMarks.swift`（查找本身两端共用），左边你的消息的标记取自哪些行、没取到的向 Host 要在 `TranscriptRail.swift`）；`SendFlightView.swift` 是发出的消息从输入框飞到气泡上（飞行时气泡先藏起，落地后显示）；`StreamedWords.swift` 把正在到来的回答画到末尾几行上、跟着往上让（节奏由共用的 `StreamFade` 带动）；排行与测量、文字样式、代码着色、取图片在 `OrZenShared/Transcript/`；`TranscriptCells.swift` 把每一行配成视图（一行文字是共用的 `RowText`），以及失败行上按钮做的事（重试、换模型）；`TranscriptMedia.swift` 是媒体行配成视图与打开查看器（显示什么是共用的 `TranscriptRowMedia`，见 [docs/rich-media.md](docs/rich-media.md)）；`RowCells.swift` 是各类行（每轮一行“处理了…”与过程、点开的内容、代码（超宽的行在边缘渐隐）、图片）；`TableCell.swift` 是表格，格子直接画，选中的底色是单独一层，没有选择时不创建；`BubbleCell.swift` 是你的消息与附件（超过 12 行的消息折叠）；`NoticeCell.swift` 是失败与提示（Agent 的原话、重试，模型不可用时“换模型”）；`ScrollThumb.swift` 是正文自己的滚动条（3 点宽、与左边正在读的那条标记同色，读者滚动时出现、停下后淡出，可以拖动；不用系统的滚动条），`PromptRail.swift` 是长对话左边距里你的消息的标记（像 Codex：正在读的亮一档；标记之间的间距处处相同、落在屏幕像素上；悬停时附近的标记按距离起伏伸长，起伏上下对称、顶上是圆的、两侧向内凹（越近越陡、两端又低又长），宽度按点计、不随标记多少变，正在读的那条顺着曲线不出台阶；指着的点亮，旁边显示你的消息与回答的开头；点击跳过去；起伏跟随指针、点变成线、正在读的那条换到别处，都由 `PromptRailMotion.swift` 的弹簧逐帧带动，不再每动一下指针重开一段动画）；`MessageMenu.swift` 是自己消息的菜单（从这里重来、编辑后重来、分出新对话，回退本身是共用的 `AppModel.startOver`）；`RewindReview.swift` 是会还原文件时回退前的表单：会回退的轮次（Host 有 `conversation.rewindPreview` 时列全部，没有时列本机已有的）、可选同时还原文件，点文件看它会怎样改回（经 `HostRequests` 的 `rewoundTurns`、`restorePatch`）。`ActionCells.swift` 是回答下的操作行（拷贝、分支、翻译与时间，鼠标在这一轮上才显示，最后一条一直显示）与分支对话里“从这里分出”的分隔线；翻译时的改写动画在 `TranscriptController` 里（共用的 `Rewrite`）。`TranscriptSelection.swift` 是跨行选择：在正文文字上按下拖动，由正文统一跟踪，第一行从按下处起、中间各行整行、最后一行到指针处，拖到边缘自动滚动，滚出又滚回的行保留选中，⌘C 复制整段（行间空一行，列表按 Markdown 写出，共用的 `OrZenShared/Transcript/Passage.swift`）；用户消息、回答、表格、展开的明细与提示参与，步骤行与卡片不参与；点链接、双击、三击仍由文本视图处理。所有正文文字的选中底色都用系统的选中色（共用的 `ChosenTextLayout` 把系统给不在焦点上的文字的不透明灰色换掉，否则跨行选择只有按下的那一行是选中色、其余是灰色，窗口在后面时全是灰色）。`PassageBar.swift` 是松手后出现在选中内容末尾下方的小横条，写着“引用”和“旁问”（旁问等同右键菜单的“引用并旁问”）：下方被输入框挡住时放到选中内容上方，左右不超出正文；点了以后取消选择；取消选择、滚动、打字时消失。
- `Sidebar/`：侧边栏（AppKit）：`SidebarController.swift` 是浮在窗口玻璃底上的面板（离窗口边 8 点，圆角与窗口同心，算法见 `Design/WindowPanel.swift`；子代理卡片是 16 点）（点按行、列表各行的视图与表格本身在 `SidebarListRows.swift`）（材质见下面的 `Design/MaterialView.swift`）、`NSTableView` 与行的排法，`SidebarTop.swift` 是顶部：窗口按钮下方居中的放大标志（`SidebarMark.swift`，下拉时两半分开、换排序时转半圈；点一下在按项目、按对话之间切换），标志两侧、底边与标志对齐，指针在侧栏上时才淡入：左边主机按钮（当前选择的图标和名字，点开主机菜单，在上面滚轮或左右滑动一台台换主机），右边设置、搜索、新对话（新对话页打开时新对话亮起），`SidebarPull.swift` 是触控板在列表顶端下拉换排序（列表跟着手指下移，后面露出文件夹和时钟，过一档轻震，松手切换）（分组展开收起只插入或删掉那几行，归档列在最后；“更早”和“归档”前面有一个看不见的空行，列表短时把它们推到最下面），`SidebarCells.swift` 是行的基类、空行与折叠行，`GroupCell.swift`、`ConversationCell.swift` 是分组（项目、聊天、归档，以及按时间排时的今天、昨天、更早）与对话各行（自行绘制文字，内容不变就不重新绘制；对话与项目在行内重命名；项目行画项目标志与表示对话数的圆点，圆点每个一个图层，运行中的呼吸），`FoldCell`（在 `SidebarCells.swift`）是组里第 10 个之后的折叠行与收起行，从底部收起时箭头留在屏幕原处，`SidebarParts.swift` 是行的零件（圆点、改名的输入框、按钮、行底色、悬停时控件的弹出动画，模型起的标题换上时的动画 `TitleReveal`：旧标题整体模糊淡出，新标题逐字从模糊变清晰，带模糊的逐字绘制在 `Design/Controls.swift` 的 `LineText`），`SidebarMotion.swift` 是行的增删动画（只替换变化的一段，下面的行滑到新位置，新行随展开的空间淡入；换排序或主机时原地重排：留下的行滑到新位置，离开的淡出，新来的淡入，滚动位置不变），`ConversationMenu.swift` 是对话的右键菜单（重命名、置顶、归档、移到别的项目或文件夹、删除）、项目的菜单和删除项目的确认，`SidebarFooter.swift` 是用量（系统不允许通知时多一个铃铛；悬停在用量上显示每个窗口剩余多少、何时恢复，三列对齐；放不下时各家名字按宽度平分剩下的地方：先剪最长的，剪到和别的一样长就一起剪，剪掉处末字淡出；短到两三个字母时名字淡去，只留圆圈，悬停显示名字）；显示哪些、什么顺序按共用设置 `limitsDisplay`，在设置“用量”页的“用量圈”里拖动排序、开关（`Views/SettingsLimitsDisplay.swift`）。
- `Composer/`：输入框（AppKit）：`ComposerField.swift` 是文字框（Return 发送、输入法组字时不误发、组字中的拼音也参与变高、最多增长到八行、粘贴文件与图片），`ComposerView.swift` 是玻璃框、添加文件、发送与停止（强度条与模型条的开合在 `ComposerViewBars.swift`）（请求等待时写的话作为回复，⌘↩ 排到这一轮之后，⇧⇥ 切换权限；发到哪里由共用的 `MessageRoute` 决定，发送、排队与编辑在 `ComposerSend.swift`，候选与 ↑ 找回在 `ComposerSuggestions.swift`）：一行放得下时是胶囊，放不下时变成文字在上、按钮在下的圆角矩形；`ComposerMorph.swift` 让变高、变形与打开强度条逐帧过渡（0.26 秒缓出）；`ComposerChips.swift` 是输入框里的小控件：最左边的 Harness 按钮（取代加号；模型名作为文字框里很浅的提示，开始输入就消失；变成两行后显示在按钮旁边），发送按钮左边点阵字的思考强度与快速模式的闪电（模型有快速档时才出现；一行时文字可以写到发送按钮前，开始输入后它们变得很浅，文字写到时让开）；`ModelStrip.swift` 是点 Harness 按钮后整个输入框原地变成的一条（从按钮处展开，与强度条同一套开合）：左边这台主机选定显示的 Harness 图标（最多 4 个，点一下就换；当前对话用的不在其中时仍照常显示它的模型与权限），中间是当前 Harness 的模型（默认模型写成它实际用的模型，每个系列只列最新版本，其余在“更早…”里展开；放不下时横向滚动、边缘渐隐），右边回形针（添加文件，本机对话还能选文件夹）与盾牌（只有图标；点了中间换成各种权限，不写说明）；选中后片刻收回，←→ 逐个选、Tab 换 Harness、Return 与 Esc 收回，每一项都是无障碍按钮；点强度打开 `EffortBar.swift`：整个输入框变成可拖动的强度条（从强度字处展开，强度字在左，轨道到最右端，点越往边缘越密；不列不思考的档位；每一档的点都向右流动、闪烁，每升一档约快 2.6 倍、闪亮的点约多一倍，快了拖成短横条，换档时速度渐变；没有单独的高亮区；关闭时整条保持填充缩回强度字，快缩完才淡出，条里的字随变窄淡掉；方向键逐档，松手后片刻回到输入框（指针还停在强度条上时等它离开再回），Return、Esc 立即回）；添加文件在菜单“对话 › 添加文件…”（⌘⇧A），也可以粘贴、拖进来（拖到文字上也作为附件，不再写成路径）；`ComposerFiles.swift` 是添加、上传（从文件边读边传，单个最大 1 GB）、打开与移除附件，文件夹写成路径的 @ 提及随消息发送（只对本机）；`ConversationControls.swift` 是放在窗口右上角的位置与 Agent 扩展的状态，由输入框填写、顶部一行摆放；`EditBanner.swift` 是编辑后重来时输入框顶部的提示；`QueueTray.swift` 是排队的消息（贴在输入框上沿，撤回、插话，暂停时“继续发送”）；`ComposerChoices.swift` 是位置、权限、Agent 与模型、思考强度的菜单与选择，以及填写右上角的控件；`ModelMenu.swift` 是模型列表（当前 Agent 的模型在前，其他 Agent 各在子菜单，每个系列只列最新版本），输入框与失败行的“换模型”共用；菜单打开时才创建，每个对话各自保留未发送的草稿与文件；`AttachmentTray.swift` 是待发送的文件（加入即上传）、文件夹与粘贴的长文字（发送时作为单独一段）：图片与视频只显示缩略图（视频带封面与时长），文件、文件夹用主题的两种灰画图标（共享的 `FileGlyph`）、名字写在下面；多个时叠成一摞、角上写个数，点一下横向展开，点其中一个打开，点空白处收拢；`SuggestionList.swift` 是输入框上方的候选：以 `/` 开头时的命令，`@` 开头的词对应项目里的文件与文件夹（Host 的 `files.search`，选中后写入路径，文件夹接着列出里面的内容）；`PromptRecall.swift` 是空输入框按 ↑ 找回发过的消息；没发出的草稿由共用的 `DraftStore` 存盘；`QuoteTray.swift` 是引用的卡片（每段一张，下面写批注，发送时由共用的 `QuoteDraft` 拼成消息）；`ComposerRequest.swift` 把 Agent 等你的请求放在框的顶部：提问由 Return 或发送键去下一题或交出回答，输入框为空时按数字直接选；权限与计划点选项决定，写在框里的话由发送键“回复”作为拒绝的理由；对话打开时已在等的请求直接就位，打开后新来的由框的上沿升起露出。
- `Palette/`：盖在窗口上的浮层（AppKit）：`Overlay.swift` 是共用的外框（标题栏下方、正文栏中间、窗口变暗、点外面关闭、出现时的下落）；`PaletteView.swift` 是 ⌘K 的搜索框、按键与结果，只在输入变化时搜索，按对话标题与项目名找对话（按项目名找到的，右边写出项目名并加粗命中处），名字含搜索词的项目列在最上面（前面是项目自己的标志），选中后侧栏换成按项目排、展开它并滚到它（`AppModel.locate`，侧栏隐藏时先显示）；`PaletteRows.swift` 是结果行、分区标题与分隔线，自行绘制文字（搜索框右边不写关闭键）；`FolderPicker.swift` 是别的主机上的文件夹选择（路径、⌘↑ 上一层、文件夹列表，内容是 SwiftUI）。
- `Views/`：仍用 SwiftUI 的页面：新对话页（`NewConversationView.swift`：一隙标志、“现在 / 最近 7 天”两个小标签（最近 7 天是各主机 `usage.summary` 合起来的用量日历，约五个月）、几台主机时选主机、最近项目卡片，别的主机上“选择文件夹…”打开 `Palette/FolderPicker.swift`（`FolderChoice` 按主机选这台 Mac 的面板或它，对话“移到 › 其他文件夹…”也用）：经那台主机的 Host 逐层浏览或输入路径）、设置窗口（四组七页，`SettingsView.swift` 窗口、页面列表、顶栏与“通用”（通知、打开方式、这台 Mac 的连接，最后是外观与材质入口），`SettingsKit.swift` 设置的共用部件（卡片、行、行间线、组名、展开箭头与展开内容、说明、悬停、主机圆点、比例条），`SettingsAgents.swift` Harness 配置页（新对话的默认 Agent、输入框显示的 Harness（最多 4 个）、各 Agent 的默认模型与思考强度，存在 Host 的共用设置里；登录与 Agent 的选项；Pi 一组下面接各主机 Pi 的总表），`SettingsUpdates.swift` 设备与连接最上面的更新卡片（App 的版本、检查更新与立即更新，落后的 Host 各一行，有新版本的 Agent 与全部更新），`SettingsMachines.swift` 设备与连接（更新卡片下面是成对的添加主机与添加客户端（点“邀请”在卡片里就地展开，`InviteViews.swift`），和用邀请加入；主机：每台一张卡片，版本与更新、路线与隧道设置、重命名、移除（它退出你的设备，所有客户端都去掉）；客户端：各主机报的合在一起列一次，不列这台 Mac，可移除；这些表单在 `SettingsMachineSheets.swift`），`SettingsVersions.swift` 各主机上各 Agent 的版本（设备与连接页用），`SettingsSections.swift` 扩展（按用途分组，基础扩展不列）与按类型画的设置项，`SettingsPrompts.swift` 全局提示词（列出任何一台主机装了的 Harness：规则文件、追加的内容、按模型的模板），`SettingsHarness.swift` 与 `HarnessMatrix.swift` 各主机各 Harness 的 MCP 与 Skill（矩阵、复制、删除、添加），`SettingsPi.swift` 各主机 Pi 的模型提供方与扩展，在 Harness 配置页 Pi 一组下面（提示词那一组放在全局提示词页），`SettingsModelChoice.swift` OpenCode 与 DeepSeek 挑选模型的弹窗，和下面 Pi 的弹窗共用 `ModelSheetParts.swift` 里的列表与底部，`SettingsPiModels.swift` 一个提供方：改名，模型的添加、移除、拖动排序、设为默认，写到内容相同的每台主机；`SettingsPiModelEditor.swift` 一个模型的名称、上下文、最大输出、思考与图片；`SettingsPiAddModels.swift` 从提供方的服务列出可添加的模型，`SettingsUsage.swift` 统计与用量（四项统计、日历、模型排行，全部主机或一台），`SettingsLimits.swift` 额度（按账号），`UsageCalendarView.swift` 用量日历（每日的方格、每周与累计的柱形，悬停显示数字，点一天看对话），`UsageDetailSheet.swift` 一个模型或一天用在哪些对话上，点开进入对话，`ImportSheet.swift` 导入旧会话（选 Agent、搜索、勾选后导入，已导入的不能再选），`MaterialSettings.swift` 材质，`SettingsModel.swift` 读取与修改 Host 上的设置）。几台主机的数据都经 `[HostModel].ask` 同时去问，谁先回答先显示，一台不回应不拖住其他台。

## OrZenShared

与平台无关的 App 源文件，XcodeGen 把它编进 `OrZenMac`。

- `Localizable.xcstrings`：界面文字的字符串目录，中文是源语言，带英文；系统语言是英文时显示英文（OrZenKit 有自己的一份）。拼接成串的文字用 `String(localized: "、")`、`String(localized: "，")` 做分隔，英文是逗号。Mac 系统权限询问里的说明文字的英文在 `OrZenMac/InfoPlist.xcstrings`（手机的另有一份：同一项权限两边说法不同）。
- `Platform.swift`：AppKit 与 UIKit 名字不同的地方：字体、颜色、图片、边距的别名，动态颜色、sRGB、斜体，`Device`（告诉 Host 的设备名、主机列出它时用的设备名与平台、App 是否在前台、回到前台与将退出或离开屏幕的通知），`Drawing`（当前绘图上下文、填充圆角框）。
- `Model/AppModel.swift`：选中的对话、新对话的设置、发送、回答请求、标记已读、侧边栏分组的展开记录；主机列表（Mac 创建时交给它的本机 Host，与在设置里添加的主机，可在运行中添加、重命名、改路线、移除）；按 Host 编号找主机、通知里写的位置（用量圈的顺序与显示在 `Model/HostLimits.swift`）；选中的对话变了之后界面另做的事（`onSelectionChange`，Mac 由主窗口设）。
- `Model/Machines.swift`：你的主机：记录（编号、Host 编号、名称、路线）存在 App 的设置里，从同步的主机名单补进来，各台给这台设备的令牌存在钥匙串；路线的写法（`主机:端口`、`ws://`、`http://`、Tailcat）。
- `Model/Owner.swift`：共用密钥（[docs/connection.md](docs/connection.md)）：经 iCloud 钥匙串同步的共用密钥与主机名单，这台设备自己的钥匙、编号与证书，签证书与撤销；本机切换设备组时在钥匙串里完整保存新身份和邀请名单；共用密钥按编号存（几把同时在时，主机多的那把在用），两把合成一组用的移交；主机报告的状态（`MachineState`）。
- `Model/Invite.swift`：邀请：生成（把加密的共用密钥和主机名单存到连着的每台主机上，链接里只带解开它的密钥）与凭链接加入。
- `Model/DeviceSession.swift`：设备拿证书向主机换令牌（`/v2/session`）；对 Host 发一个小的 JSON 请求（`postJSON`）。
- `Model/Identity.swift`：App 的身份，构建时从 `Config/identity.xcconfig` 写进 Info.plist 的 `OrZenIdentity`：App 组、App 的文件夹、链接前缀、本机 Host 的标识与端口、推送服务地址。
- `Model/Keychain.swift`：钥匙串里 App 自己的条目：主机给的令牌（`Keychain.machines`）、这台设备给推送服务的密钥（`Keychain.push`）、这台设备的钥匙与证书（`Keychain.device`），以及同步到你各台设备的共用密钥与主机名单（`Keychain.owner`，没有钥匙串权限的 Mac 构建只存在本机）。
- `Model/ConnectionWatch.swift`：Mac 唤醒、回到前台、网络变化时让每台主机的连接立即检查（不等下一次心跳），断开的立即重连，用后面的路线连着的试回前面的路线。
- `Model/HostModel.swift`：一台主机：连接（几条路线依次尝试）、对话列表、Agent、用量额度、斜杠命令。`Model/HostNames.swift`：项目的名字，别的对话发来消息、回答送去和“已发给”指向的对话叫什么。`Model/HostPreferences.swift`：经这台主机的 Host 共用的设置：项目名、新对话的默认值、输入框显示的 Harness（最多 4 个）、显示哪些用量圈，先改本机再与 Host 的合并，另一台设备改了由 Host 通知。`Model/HostWatching.swift`：打开对话（内存、本机副本、Host 依次取）；只向 Host 要屏幕上的对话与前面那张卡片的更新，其他打开过的对话留在内存里；截断的长回复按需取全文；打开对话后在后台取完全部历史，攒齐后一次放进正文。
- `Model/HostRequests.swift`：向这台主机发出的请求：发送与新建、修改与删除（置顶、归档、已读、换模型）、回退与分支、还原文件、附件与文件、子代理、通知的详情、设置窗口的调用；`[HostModel].ask` 同时问几台主机、谁先回答先交出。
- `Model/HostUpdates.swift`：这个 App 要求的 Host 更新，直到结束（暂存、切换、断开、重新回答时报告结果）；Host 运行的提交和它来源的提交，是否落后（`isBehind`），以及另一台 Mac 的 Host 是不是要等那边的 OrZen 先更新（`waitsForItsApp`）。
- `Model/ConversationModel.swift`：一个对话在本机的条目与轮次，合并推送与流式文字，变化合并后通知正文；从本机发出的消息先作为本机条目显示（新对话在 Host 建好、打开之前放进去），Host 的记录到了再接替它并记下对应关系，发送失败就撤掉。
- `Model/SnapshotStore.swift`：本地快照（对话列表、每个对话最近 300 条），启动时先显示它再向 Host 补差；对话列表在后台读取和排序，与创建窗口同时进行。一个文件半秒内的多次改动只在快照队列里排序、编码、写入最后一次，退出前写出还在等的。Host 删掉的对话不再写回副本，每次启动在列表读全后清掉 Host 上已没有的对话留下的副本。
- `Model/ProjectIcons.swift`：项目标志：向 Host 要候选图（`files.icon`），做成单色图标，连同来源存在本机缓存里，启动即显示，来源变了才重新读取。
- `Model/SidebarModel.swift`：侧边栏的排序（每组的对话、组的顺序、新对话页的统计）与 ⌘K 的标题列表，随对话逐个更新；标题预先转成小写，按字节比对；状态图标的取法。
- `Model/Perf.swift`：启动、正文构建与请求耗时写进系统日志；`-OrZenLaunchProbe` 测量启动时间、CPU 时间与主线程自己的 CPU 时间。
- 测试用的启动参数（代替主机与外部服务，测试开始时打开某一页，`-OrZenLaunchProbe`、`-OrZenMotionProbe` 等测量）都在 `#if ORZEN_TEST_HOOKS` 里：构建设置 `ORZEN_TEST_HOOKS` 默认打开，装给用户的版本（`scripts/build-mac.sh --install`）关掉，见 `project-base.yml` 的 `testHooks`。
- `Model/Observing.swift`：AppKit 视图跟随 `@Observable` 模型的工具：读取过的值变化后，下一轮再运行一次。
- `Model/Notices.swift`：页面监听的系统通知，页面释放时一起注销。
- `Model/NotificationButtons.swift`：通知上回答权限请求的按钮；请求已经撤回或处理过时补一条说明。`Model/RequestNotices.swift`：请求不再等待后，把它的通知从通知中心收回，Mac 和手机共用。
- `Design/Theme.swift`、`Design/Glyphs.swift`：设计规范（颜色、字号、间距、动效）与状态图标；`Design/FontScale.swift` 是 Mac 的字号比例（80% 到 160%，设置里的滑块、“显示”菜单与 ⌘+ ⌘- ⌘0）：选中的比例和画出来的比例分开，打开的对话先在后台按新比例排好正文，再让侧边栏、输入框和正文在同一帧换上；手机上永远是 100%；`Design/StateDot.swift` 是对话状态的圆点（对话的点 Mac 8 点；项目行那串是简单的实心点，Mac 4 点；颜色、深浅、呼吸、转针、空心区分九种状态，形状由渲染服务器画），侧边栏的行、项目行的那串点、⌘K、新对话页与子代理都用它；`Design/StepSymbols.swift` 是步骤各种类的系统图标的名字（一种意思只用一个图标，各处都引用这里），`Design/StepSymbolDrawing.swift` 把它们画进文字和图层；`Design/Rewrite.swift` 是换语言时文字原地改写的遮罩动画；`Design/Glide.swift` 是逐帧跟随目标的弹簧（短对话上方的空白、正文贴底跟随新内容的滚动都由它移动，新内容不断到来时速度连续）；`Design/SendFlight.swift` 是消息发出时从输入框飞到对话里的路径（文字原地等到气泡出现才起飞，时长 0.48 秒、每帧追随气泡的实际位置、新旧换行交叉淡化），飞行视图按它画；`Design/TitleReveal.swift` 是模型起的标题换上时的动画（旧标题整体模糊淡出，新标题逐字从模糊变清晰）与逐字带模糊的绘制 `BlurredLine`（每个字画成自己的阴影，侧边栏与顶部标题用它）。
- `Design/OrZenMark.swift`：OrZen 标志“一隙”的两半轮廓（`Brand/orzen-mark.svg`）和中间那道缝的中线，新对话页用它。
- `Design/GapLight.swift`：首次启动的开场“一隙光”（光沿缝走、缝亮起、再转到两半上），图标与取景框互变（`MarkFinder`）和等 Mac 允许时沿框转的光（`FinderRunning`）。
- `Views/InputBox.swift`：SwiftUI 文字框的统一样式（细边、无底色、占位字用输入框的灰）：添加主机、重命名。
- `Design/LogoMark.swift`、`Design/SVGMark.swift`：把项目的标志图做成单色图标（iOS 的 ImageIO 读不了 SVG，由 `SVGMark` 按文档顺序画出路径、矩形、圆、线与多边形，带颜色、分组、变换与描边；`VectorPath` 读完整的 SVG 路径语法，含相对坐标、二次曲线与圆弧）：透明边的图取形状，App 图标式的去掉底板留图形，图形太单薄时保留底板挖洞，实心块与横幅不用；按实心程度定大小，和文件夹图标看起来一样大。
- `Design/HarnessIcon.swift`、`Design/VectorPath.swift`：各 Harness 的单色矢量图标（Claude Code 的星芒；Codex 的标志；Pi 的点阵），路径取自 MonoCode（MIT），由 `VectorPath` 解析 SVG 路径。
- `Design/UsageRings.swift`：用量的双圈（内圈最短的窗口、外圈最长的，剩多少画多少，用完变红）与百分比写法，侧边栏底部用它。
- `Design/Shimmer.swift`：运行中那一轮的一行上扫过的光（遮罩，由渲染服务器画）。
- `Design/EdgeFade.swift`：输入框里的文字多到要滚动时，在还有内容的那一边（上、下）渐变淡出，不把一行切成两半。
- `Design/Breath.swift`：运行中对话的圆点呼吸（亮暗往复，所有圆点同一节奏，减弱动态效果时静止）。
- `Design/EffortDots.swift`：思考强度条的状态、动效与绘制（点阵流动、闪烁、刻度、强度字）。
- `Design/DotMatrix.swift`：5×7 点阵字（大写字母与数字），写思考强度。`Design/RequestMark.swift`：请求卡左上角的图标，用系统图标、与正文步骤同一个灰，七类各一个：提问是带问号的气泡，扩展的请求是举手，运行命令是终端，调用工具是插头；修改文件、读取文件、计划直接引用正文步骤的图标：笔、文档、方框列表；只有名字，卡片上的样子在 `Design/RequestMarkView.swift`。
- `AppIcon.icon`：App 图标（Icon Composer 文件）：`icon.json` 是底色、玻璃与浅色深色的颜色，`Assets/left.svg`、`right.svg` 是两半，由 `Brand/logo.py` 生成。
- `Model/SidebarRows.swift`：侧边栏的行（主机、项目、对话、归档）与哪些项目展开的规则；每组（聊天、项目、归档）只列前 10 个对话（打开的对话排在后面时列到它为止），下一个露出上半截、渐隐，下面是展开的箭头；展开后末尾是收起的箭头（`AppModel.unfolded`，退出后恢复折叠）。
- `Design/Appearance.swift`：深色、浅色、跟随系统（存在 App 的设置里，没选过是深色，系统浅色时也一样），Mac 在启动前设在 `NSApp`，手机设在每个窗口上；手机的启动画面是固定黑底，不跟系统闪白。
- `Design/FileGlyph.swift`：待发送的文件与文件夹的图标，用主题的两种灰。
- `Model/Subagents.swift`、`Model/SubagentList.swift`：一个对话的旁问与子代理清单（旁问、Host 开的子对话与 Agent 自己的子代理步骤）：旁问在前、子代理在后，每组里在干活的（运行、等回答、要处理）在前、按开始从新到旧，这样运行中的位置不跳，其余按最近活跃从新到旧：标题取 Agent 给的（委派时的标题、Claude Code 的简短说明、Codex 的任务名），每个一张对话里不重复的脸；`SubagentList` 在卡片叠显示期间跟着它、按需向 Host 要 `delegate.tree`，并做停止、合并。`Model/DeckOrder.swift`：卡片叠的顺序（新条目的卡片插在列表里它前一个条目的卡片后面，刚问出去的旁问卡片认领它的条目而不另开一张；平铺时列表、还没问的新旁问、按列表顺序的条目，其余从新到旧）。`Model/AsideQuestion.swift`：旁问卡的提问逻辑（标题、引用、没发出的字、不能问的原因与离线提示、第一问和追问的发送与失败退回）；已经问过的旁问离线时照常显示正文，不再盖一层“主机离线”；`AsideMemory` 记着每个对话打开过的旁问，决定卡片打开时先显示哪一张，也留着没发出的字。
- `Design/PixelFace.swift`：子代理的头像，取自 DiceBear 的 Pixelbot（公共领域）：7 种眼睛 × 5 种嘴，12×12 网格中间的 10×10，用正文的墨色、无底框；运行中眼睛左右看、偶尔眨眼，所有头像共用一个每秒 15 拍的时钟，只在有运行中的头像显示时走；做完换大笑并变暗，失败变暗。`OrZenMac/Design/PixelFaceView.swift` 画它。
- `Model/ComposerSettings.swift`：输入框为它写入的对话选择的东西：Agent 与模型、思考强度与快速模式、权限；打开的对话直接在 Host 上改，新对话页改草稿，选的也记为这个项目下次的设置；输入框写的模型名（`modelText`，Agent 默认时用最近一轮实际的模型）；模型按系列只留最新版本（`splitByVersion`）。
- `Model/PushService.swift`：推送服务的地址（身份设置），设备自己生成的密钥（在钥匙串）和由它算出的推送密钥；设备连上主机时把推送密钥告诉它（`HostModel`）。
- `Model/PlanApproval.swift`：批准计划后用哪种权限继续，按 Agent 记住，第一次是“自动接受修改”。`Model/ComposerAsk.swift` 的 `WaitingAsk`：输入框问哪些请求、按什么顺序：这个对话自己的在前，各台主机自己的请求（认不出对话的系统框，`HostModel.machineRequests`）在后，标主机图标与主机名，回答交给提出它的主机。`Model/RequestDecision.swift`：权限、计划与扩展的请求在输入框里的样子（标题、命令或差异、扩展的图片与说明、选项与图标、写字时的提示）：扩展的按钮按名字与样式配图标（允许、始终允许、拒绝、始终拒绝、密码、稍后），先允许、后拒绝；`Model/ComposerAsk.swift`：输入框正在问的请求，提问或决定之一，内容有变（Agent 的模式到达、扩展的说明更新）就重画；扩展的请求只认按钮，写的字照常发到对话。回答也在这里：答案在路上时请求先收起，没送到就回来；写字拒绝权限或计划时没送到，字也回到草稿。
- `Model/Threads.swift`：`LockedValue`、`Pending`：线程之间交接数据。
- `Model/DraftStore.swift`：没发出的草稿存盘（停止输入半秒后、退出时写入）。草稿里的附件告诉 Host 还在用（`attachments.hold`：附件进草稿、重新打开带附件的草稿时），清理时 30 天内告知过的不算没用的上传。
- `Model/SubagentStep.swift`：Agent 自己的子代理（对话里的一步）当作一个对话来读，跟着它的进展更新。
- `Transcript/TextStyles.swift`：正文的文字样式。`Transcript/TextLayout.swift`：测量与绘制（同一套 TextKit 设置）：`TextMeasurer` 量大小，`LaidOutText` 是后台排好的一整套文字对象，`TextDecorations` 画文字后面的东西（行内代码的底、链接线、改动行的底色、引用的竖条），`TextDrawer` 画表格的格子，也回答格子里某一点是哪个字、某几个字画在哪里。`Transcript/TableWords.swift` 在这上面算整张表的选择位置、底色与光标，并写进剪贴板，两端共用。`Transcript/MathRenderer.swift` 接入原生绘制库 SwaTex，负责行内公式附件与块级公式测量、动态深浅色与复制原文回填；Mac 和手机的独立公式行在各自的 `MathCell.swift`（超宽横向滚动并在边缘渐隐）。
- `Transcript/StreamPacer.swift`：正在到来的回答以多快的速度露出、何时把更多的字交给排版；只管打开对话之后才到的文字，已有的回答与历史直接显示。`Transcript/AnswerPath.swift`：回答的各行与露出位置，跟随的底部由它算出。`Transcript/WordFade.swift`：经过露出位置的词何时淡入（系统“减少动态效果”打开时直接显示）。`Transcript/StreamFade.swift`：逐帧带动以上几样，两端共用。`Transcript/ArrivingText.swift`：末尾正在出现的几行单独画。`Transcript/StreamProbe.swift`：四种节奏逐帧记录，供 `scripts/scale-check.sh`（只编进测试副本）。
- `Transcript/TranscriptRows.swift`：正文控制器的基类：这一次构建的行、行高与文字、一次一个的后台构建、发出的消息当场补上的一行、被点的行留在原处、屏幕上的位置（`OnScreen`）；Mac 的控制器只加表格视图、滚动与单元格。`Transcript/RowChanges.swift`：按前后缀比对变化的行。`Transcript/TranscriptSections.swift`：屏幕附近该持有哪几段、跳到没取到的一段；`Transcript/SectionHeights.swift`：没持有的段有多高（上次排出的，没有就估计）；`Transcript/MeasureAhead.swift`：新取到的段用几个核同时量高度；`Model/SectionStore.swift`：取来的段在本机的副本与总量上限。`Transcript/TranscriptFind.swift`：对话内查找（Host 给出可能有的段，逐段取来核对），`Transcript/FoundWords.swift` 是命中处。`Transcript/AnswerTranslation.swift`：回答的翻译。`Transcript/StreamGauge.swift`：每次回答的出字间隔与每步用时，记进日志。`Transcript/ScaleProbe.swift`：`scripts/scale-check.sh` 用，App 自己在长对话里操作并测量（只编进测试副本）。`Transcript/RowText.swift`：每轮、每步、汇总、已回退的一行文字与图标，代码块折叠后显示的部分。`Transcript/TranscriptRowMedia.swift`：媒体行显示什么（图片与它的取回、网络图片点了才载入、步骤的图片与声音、文件的说明、视频与 PDF 的封面、你的消息里的附件）。`Transcript/FileLink.swift`：回答里文件链接的路径与行号（`path:12`、Codex 写的 `path:12:5`、`path#L12`）。表格的格子是画出来的（`TableLayout`、`TextDrawer`），链接与正文同色、同样一条细线，各自的位置供点击与读屏。
- `Transcript/TranscriptLayout.swift`：在后台排行与测量（最新的 96 个新行顺带排好版）。
- `Transcript/TranscriptMetrics.swift`：各种行的尺寸（附件、图片、你的消息折叠、不是你打的消息展开后的方框（`RelayMetrics`）、点开的一步、代码块）。
- `Transcript/TableLayout.swift`：表格的列宽与行高。
- `Transcript/CodeHighlighter.swift`、`Transcript/ImageStore.swift`、`Transcript/DiffLink.swift`：代码着色、图片取回与缓存（透明图片的垫底颜色）、一轮改动的文件的链接。
- `Transcript/DocumentText.swift`：Markdown 文件排成一段文字，用回答的样式：图片在行内（相对文件所在的文件夹，经那台主机的 Host 读取）、代码块与分隔线画在文字后面。`Transcript/DocumentAttachments.swift` 是它放进文字的图片（Mac 由附件的 cell 画）和手机上的表格。`Transcript/TextAlignment.swift`：段落靠左、居中、靠右，正文表格的列与文件预览共用。
- `Model/StartOver.swift`：回到某一轮重来（从这里重来、编辑后重来、失败后重试与换模型后重试）：Host 会还原文件时才交给界面询问（读还原清单出错时报给用户，不回退；换模型重试时先问再换）；编辑后重来时编辑的内容留到真正回去以后，取消询问或 Host 没做成都还在；分出新对话。`Model/MessageRoute.swift`：输入框写的话发到哪里：编辑中的消息、等待的请求、对话本身。
- `Model/FileEditing.swift`：改文本文件：停止输入 1 秒（组字时不算）、⌘S、完成、关闭时经 Host 的 `files.write` 写入；文件被别的程序改过时不覆盖。编辑视图实现 `SourceEditing`（输入、组字、询问与提示）。`SourceText` 是源码的样式与着色。
- `Views/RequestPanel.swift`：等你处理的请求都放在输入框顶部，对话里不出卡片：Agent 的提问、权限与计划，扩展的请求（UCU 的授权与系统密码框、登录到期提醒，带截图）。提问的选项前是数字键帽，权限是对勾、两个对勾、叉，计划是各个权限模式；单行的选项在 Mac 上 44 点高，选项之间是从文字处开始的淡细线（`Theme.rowLine`），第一项上面和最后一项下面不画线；写在输入框里的是自己的回答或回复，见 `Model/QuestionAnswering.swift`。要密码的按钮弹窗输入密码；修改文件的差异预览（`DiffPreview`）也在这里；`Views/CardButton.swift` 是卡片与表单的按钮。

## 语音输入

按住输入框说话，识别全部在客户端本地完成（内置苹果端侧语音识别、OpenAI 格式、自定义识别服务），见 [语音输入与识别服务](docs/voice-plugins.md)。

- `OrZenKit/Sources/COrZenONNX/`：C++ 封装的通用 ONNX Runtime 运行器（会话、张量推理、原位 KV 缓存、最大值检索）与系统 `libbz2` 流式解压接口；静态库通过 `scripts/fetch-onnxruntime.sh` 下载校验到 `OrZenKit/Vendor/onnxruntime.xcframework`。
- `OrZenKit/Sources/OrZenVoiceCore/`：识别核心库：`VoiceCoreTypes.swift` 模式与元信息定义、`VoiceAudioPipeline.swift` 采样率转换与系统原生 Opus/WAV 编解码、`VoiceAudioFeatures.swift` 原生声学特征提取（HTK Fbank 与 Whisper Mel）、`AppleSpeechRecognizer.swift` 系统端侧识别、`OpenAISpeechRecognizer.swift` OpenAI 兼容转写、`VoiceModelFiles.swift` 模型目录沙盒、安全流式解压（ZIP/tar.gz/tar.bz2）与原生权重转置切片、`VoiceModelDownloader.swift` 断点续传与完整性校验、`VoiceScriptFetcher.swift` 严格 HTTPS 脚本拉取与隐私脱敏、`VoiceCustomBridge.swift`、`VoiceCustomONNXBridge.swift`、`VoiceCustomManifestParser.swift`、`VoiceCustomShim.swift`、`VoiceCustomRuntime.swift` 与 `VoiceCustomSession.swift` 基于系统 `JavaScriptCore` 沙盒的自定义识别服务引擎（原生网络与流式长连接、摘要/压缩、隔离存储、通用端侧模型运行器与预热保活）。
- `OrZenVoice/Shared/`：`VoiceDictation.swift` 一次按住（麦克风、识别、文字与音量回到主线程），`VoiceRecognition.swift` 识别路由与测试替身，`VoiceRecorder.swift` 录音（测试用声音文件代替），`VoicePreferences.swift`、`VoiceModelManager.swift` 与 `VoiceSettingsModel.swift` 本机设置、多自定义服务隔离目录与钥匙串密钥、模型下载进度状态，`VoiceWaveLayer.swift` 输入框外的波纹。
- `OrZenVoice/Mac/`：接到 Mac 的输入框（左键按住）与设置页（三种识别方式、多服务列表、端侧模型下载管理与动态自定义字段）。

## Brand

详见 [标志与 App 图标](docs/brand.md)。

- `logo.py`：按几个数（圆角方形的宽与指数、S 曲线经过的点、弯缝宽）算出两半，拟合成贝塞尔曲线，写出下面的标志和 App 图标的两个图层；用 `uv run --with shapely python Brand/logo.py` 运行。
- `orzen-mark.svg`（颜色跟随文字）、`-ink`、`-paper`、`-black`、`-white`：标志的各种颜色；`orzen-mark-small.svg`：32 px 及以下用，弯缝加宽。
- `app-icon-preview.png`：App 图标四种外观（默认、深色、透明、着色）的预览。

## scripts

跑测试和构建的脚本（用法见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)）：一直等到跑完才返回，只打印结论与每项失败最先报出的几行错误，完整输出存进日志并打印路径，退出码反映成败。

- `scripts/test-changed.sh`：按分支改过的文件挑出要跑的检查并依次运行，`scripts/lib/affected.mjs` 挑选：Host 的测试按导入关系找到用到改动文件的那些，插件跑它自己的测试，其余按目录对应到推送服务、共用库、隧道的测试和 Mac 构建；`--all` 全部跑。
- `scripts/test-host.sh`：Host 的测试与类型检查，同时进行；可按文件名里的词、文件路径或测试名（`--name`）只跑一部分。调用 `scripts/lib/node-check.sh`。
- `scripts/test-kit.sh`：共用库的 `swift test`，可按套件或测试名过滤。`scripts/test-tunnel.sh`：隧道的 `go test`，可按测试名的正则过滤，日志是 `go test` 原本的输出。
- `scripts/check-public.py`：检查一个目录里有没有个人信息、密钥和指向不存在的文件的链接（个人的规则默认在 `~/.config/orzen/personal-patterns.txt`）；`scripts/hooks/pre-push` 是推送钩子，用它检查每个要推送的提交（`git config core.hooksPath scripts/hooks` 打开）。
- `scripts/update-hosts.sh`：在测试副本里试“全部更新”：两台临时主机，前面各一个替身 `Host/test/fake-update.mjs`（说能更新、落后，按方式演正常、断网不回来、已更新、更新后还是同一个版本等），不更新真实主机（[说明](docs/host-updates.md#在-app-里验证全部更新)）。
- `scripts/build-mac.sh`：Mac 能否编过（唯一的测试副本，标识是 `ORZEN_TEST_BUNDLE_ID`，逐个文件编译；`--perf` 整体优化）；`--install` 构建正式版、校验签名并换掉正在用的那个，只在主工作目录。`scripts/dev-app.sh` 用它构建后打开测试副本，几个工作树轮流用。`scripts/build-host-bundle.sh` 构建 Mac App 自带的 Host 与 Node，`scripts/embed-host.sh` 是 Mac App 最后一个构建步骤，把它放进 App（[Mac App 自带的 Host](docs/host-in-app.md)）。
- `scripts/lib/checks.sh`：这些脚本共用的部分：日志（系统临时目录的 `orzen-checks/`，保留两天）、最后一行、工作树里从主目录链接 `node_modules` 与 App 要链接的库、构建排队、各工作树共用的编译缓存。`scripts/lib/summarize.py`：从完整输出摘出结论（类型检查、Xcode 构建、Xcode 测试、Swift Testing、`go test -json`）。`scripts/lib/node-test-summary.mjs`：Node 测试的报告器，只写结论，完整的 TAP 输出另由 Node 写进日志。
- `scripts/mac-cards-check.sh <目录>`：检查并拍下卡片叠：起临时 Host、造一个有四个子代理和两个旁问的对话、一个没有旁问的对话，测试副本自己走一遍（`Cards/CardsCheck.swift`：打开、收起再打开几次、平铺、回到叠放、新的旁问、写了字没发），深色浅色各一遍，每步截图。卡片大小不一样、有透明的卡片、最前面不是该出现的那张、格子有阴影都报出来，退出码 1。`scripts/mac-cards-motion.sh <目录>`：量打开、收起卡片时正文滑动得连不连贯：长对话、十六个子代理，测试副本自己开关几次，同时录下窗口，打印第一帧走了多远、单帧最多走多远、主线程最长占多久。两个都不动指针、不挪窗口，测试窗口不在当前桌面上也能用（那时数字照样准，但系统大约每秒只给录像一帧，录不到滑动的过程）；共用 `scripts/lib/cards-host.sh`。
- `scripts/mark-column.py`：量截图里列表每行图标的中心横坐标，按列归组，偏离本列中位数超过半点的报出来（手机列表与 Mac 侧栏通用）。
- `scripts/media-samples.sh`：在一个文件夹里生成图片、视频、声音和 PDF，用来试 App 的媒体显示，并打印回答里显示它们的写法。
- `scripts/host-call.mjs`：用这台 Mac 的 Host 令牌依次调用 Host 的方法，每个结果打印一行 JSON。
- `scripts/mac-launch-time.sh`：连续启动 Mac App，给出启动到第一帧的时间和 CPU 时间。`scripts/mac-motion.sh`：轮流测量几个 App 调整窗口、收起展开侧边栏、切换对话时的掉帧。界面测试与性能测量时在后台操作 App 的工具（`swiftc` 编译到 `build/`，不动指针、不抢焦点）：`scripts/mac-scroll.swift` 给一个 App 的窗口发送触控板式的滚动事件，`scripts/mac-click.swift` 在窗口里的一点左键点击（可按住 ⌘ 或 ⇧），`scripts/mac-record.swift` 只录一个窗口、每秒 60 帧，`scripts/mac-message-menu.swift` 让测试副本对正在显示的对话里最后一条自己的消息执行菜单里的一项（编辑后重来、从这里重来、从这里分出新对话），菜单本身打开时会抢键盘。`scripts/mac-window-trace.swift` 约每毫秒读一次窗口的位置，看拖动时有没有往回跳；`scripts/mac-drag-edge.swift` 用真实指针拖窗口右边再拉回（会占用指针，只在用户不在时用）。`scripts/seed-turns.mjs` 给一个对话快速加上几百轮（假 Pi 的表格回答与工具调用，`ORZEN_SEED_IMAGE` 让每十轮一张图片；第三个参数不为空时在 Host 停着的时候直接写进数据库，十万条几秒），量长对话用。`scripts/scale-check.sh`：五百、一万、十万条和一轮五千步的对话，在 Mac 或模拟器上量打开、滚动、跳转、查找、发送、出字、切换的用时与内存、下载量，打印一张表和随长度变慢的项（`scripts/lib/scale-world.sh` 造对话，`scripts/lib/scale-table.py` 出表）。

## docs

- Host 与服务：[host.md](docs/host.md)、[host-updates.md](docs/host-updates.md)（使用中随时更新 Host）、[host-in-app.md](docs/host-in-app.md)（Mac App 自带的 Host）、[extensions.md](docs/extensions.md)、[connection.md](docs/connection.md)（多台主机的连接与部署）、[cross-machine-conversations.md](docs/cross-machine-conversations.md)（对话在项目与主机之间移动和通信）、[relayed-messages.md](docs/relayed-messages.md)（不是用户亲手打的消息）、[branching.md](docs/branching.md)、[subagents.md](docs/subagents.md)、[compaction.md](docs/compaction.md)（压缩点与 Host 发起的压缩）、[prompts.md](docs/prompts.md)（提示词的分层）。
- App：[app-architecture.md](docs/app-architecture.md)（分层、性能目标、布局、动效与透明）、[rich-media.md](docs/rich-media.md)（对话里的富媒体）、[brand.md](docs/brand.md)（标志与 App 图标）。

## Plugins/

放进 Host 数据目录 `extensions/` 的本地扩展，不随 Host 内置。

- `translate/`：翻译插件，方法 `translate.text`，用 Mac 设置里填的 OpenAI 兼容接口（Chat Completions 或 Responses）把文字翻译成中文，按内容保存译文；`translate.test.ts` 用本机假接口测两种格式。

