# Host

管 Host 的内核、数据、启动和协议。改 `Host/src/core/`、`store/`、`server/`、`contracts/`、`app.ts`、`main.ts` 或 `Host/protocol/` 前先读；规则、表结构、方法或启动方式变了就更新这份。

相关的文档：

- 各家 Agent 怎样接入：[agents.md](agents.md)
- 每个内置扩展做什么：[host-extensions.md](host-extensions.md)；写新扩展：[extensions.md](extensions.md)
- 主机之间的连接、设备与密钥、隧道：[connection.md](connection.md)
- 安装与更新：[host-in-app.md](host-in-app.md)、[host-updates.md](host-updates.md)
- 回退与快照：[branching.md](branching.md)；压缩：[compaction.md](compaction.md)；Host 文字的语言：[host-language.md](host-language.md)

## 设计原则

Host 在每台主机上运行编程 Agent，并保存对话；客户端只连 Host，不直接对接任何 Agent 的协议。调用模型、执行工具、管理上下文、加载 Skill、判断权限，都由各家 Harness 自己完成，Host 只做它们之间、设备之间的事：

- **翻译**：适配器把各家协议转换成统一的记录。
- **记录**：保存一份不属于任何 Harness 的对话记录，所有设备、所有 Agent 以它为准。
- **连接**：客户端走 WebSocket 调用方法，Agent 走 MCP 调用工具，背后是同一组对话操作。

内核另外提供任务（到时间执行、失败重试、重启后继续），其余功能都是扩展。

规则（`Host/test/architecture.test.ts` 检查第一、二、五、六条）：

1. **依赖单向**：`server` → `core` → `store` → `contracts`；`agents/` 和 `extensions/` 只依赖 `contracts/`（和只读身份设置的 `identity.ts`）。扩展之间不互相引用，只共用 `extensions/shared/`。
2. **职责唯一**：只有 `store/` 编写 SQL（例外只有只读别家程序自己的数据库，列在架构测试里并写明理由）；只有 `core/transitions/` 修改对话、轮次、条目的状态。
3. **新功能的位置**：新的条目种类、任务种类、方法、MCP 工具、能力声明，或扩展自己的 `state`。需要改内核的表结构时，先重新审视设计。
4. **进内核的门槛**：至少有两个扩展需要。内核不含某个 Agent、某个扩展专属的逻辑。
5. **扩展相互独立**：只通过方法和记录交流；关掉任何一个，其他照常运行。
6. **单个文件 700 行以内**（目标 500 行），超过就按职责拆分；确实要保持完整的写进 `LONG_FILES` 并写明原因，最多 1,500 行。总量不设上限。

## 运行

- **环境**：Node.js 22.18 以上，直接运行 TypeScript，数据库用自带的 `node:sqlite`。依赖只有 Claude Agent SDK、ACP SDK、`ws`、`yaml`；安装时排除可选依赖，不装 SDK 自带的 Claude Code，Host 运行用户自己的 `claude`。
- **启动**：macOS 上由 LaunchAgent 运行 `OrZen Host.app`，它用 node 运行启动器，启动器再运行 Host；Linux 由 systemd 运行启动器。安装脚本是 `Host/scripts/install-launch-agent.sh`、`install-systemd.sh`，**安装会停止正在运行的 Host**。更新、试运行与回滚见 [host-updates.md](host-updates.md)。
- **优先级**：LaunchAgent 的 `ProcessType` 是 `Interactive`。设为 `Background` 时，主机繁忙时 Claude Code 启动要 40 多秒（终端里 3 秒）。
- **系统权限**：macOS 把控制其他 App、读受保护的文件夹、录屏这些请求，记在 launchd 启动的那个进程名下，它下面的所有进程都算它的。所以由签了名的 `OrZen Host.app`（`Host/macos/`）做最上层：系统框写“OrZen Host”，换 node 版本、升级 Agent、重新构建都不会丢权限。若 launchd 直接运行 node，权限给的是 node 程序本身。Mac App 自带的那份记在外层 App 名下，框里写“OrZen”，App 被换掉后要整个重新启动（[host-in-app.md](host-in-app.md#app-换掉以后)）。系统不记录是哪个对话发起的。
- **数据目录**：`host.sqlite`（全部记录）、`attachments/`、`command-output/`（借用的 Agent 在这台主机运行的命令的输出）、`extension-data/`、`traces/`（打开原始记录时）等。

| 环境变量 | 作用 | 默认 |
|---|---|---|
| `ORZEN_BIND_ADDRESS` | 监听地址；非本机地址必须设置令牌 | `127.0.0.1`（启动脚本为 `0.0.0.0`） |
| `ORZEN_PORT` | 端口 | 身份设置（`Config/identity.xcconfig`）的 `ORZEN_HOST_PORT` |
| `ORZEN_TOKEN` / `ORZEN_TOKEN_FILE` | 主令牌，用途见 [connection.md](connection.md#令牌与你的设备)。文件不存在时启动脚本生成一个；两者都没设时，macOS 上读钥匙串 | 无 |
| `ORZEN_ROUTES` | 告诉客户端和其他主机的地址，逗号分隔，按尝试顺序，例如 `wss://mac.<tailnet>.ts.net:8766`；不是本机地址的 `ws://` 按 `wss://` 报 | 主机名与本机网卡地址 |
| `ORZEN_DATA_DIR` | 数据目录 | macOS `~/Library/Application Support/<Host 文件夹>`；Linux `~/.local/share/orzen-host`，尊重 `XDG_DATA_HOME` |
| `ORZEN_CHAT_ROOT` | 无项目聊天的文件夹根目录 | macOS `~/Documents/OrZen Chats`，Linux 数据目录下 `chats` |
| `ORZEN_DEFAULT_CWD` | 浏览文件夹的起点 | 个人目录 |
| `ORZEN_HOST_NAME` | 显示的主机名；在 App 里改过的优先 | 系统主机名 |
| `ORZEN_CLAUDE_PATH`、`ORZEN_CODEX_PATH`、`ORZEN_PI_PATH` | 各家程序的位置 | 常见位置与 `PATH` |
| `ORZEN_ACP_AGENTS` / `ORZEN_ACP_AGENTS_FILE` | ACP Agent 列表（JSON 数组），见 [agents.md](agents.md) | 无 |
| `ORZEN_ONLY_AGENTS` | 只运行列出的 Agent，测试用 | 全部 |
| `ORZEN_NODE_BIN` | 启动脚本用的 node | `PATH` 里的 |
| `ORZEN_DISABLED_EXTENSIONS` | 启动时停用的扩展，逗号分隔，用于没有 App 的主机 | 无 |
| `ORZEN_TRACE` | 为 `1` 时记下各 Agent 的原始收发 | 关闭 |
| `ORZEN_PARENT_PID` | 父进程退出时 Host 一起退出 | 无 |
| `ORZEN_UPDATE_SOURCE` | `host.update` 用的 Host 源码目录，安装脚本设置；没有时从连着的、有来源的主机下载新版本 | 无 |

`ORZEN_LAUNCHER_STATE`、`ORZEN_LAUNCHER_PROTOCOL` 由启动器设置，不要手动设。

## 数据模型

目录与文件的职责见仓库的 `DETAILS.md`。

每张表只有身份、归属、排序和查询用到的字段是固定列，`data` 列保存完整记录的 JSON，固定列是从记录里复制出来的。以后要按新字段查询，加一个表达式索引即可，不动数据。取值由代码校验，不写 `CHECK`。编号是带时间顺序的 UUIDv7。记录的字段见 `Host/src/contracts/records.ts`。

| 表 | 记录 |
|---|---|
| `conversations` | 对话。`project` 是工作目录在某个 git 工作树里时所属仓库的主文件夹，侧栏把它列在那个项目下 |
| `threads` | 原生会话：某个 Agent 侧的会话编号，一个对话可以有多个。记着它看到的最后一个条目位置（`seenPosition`）、从哪里分支而来。`nativeId` 为 `null` 表示下一次新开 |
| `turns` | 一轮：发送者、执行的 Agent 与模型、失败、用量、耗时、原生位置、回退标记。Agent 自己开始的一轮，发送者是本对话 |
| `items` | 时间线上的一切：消息、工具、请求、提示、扩展条目 |
| `tasks` | 必须完成或定时执行的事 |
| `state` | 扩展按命名空间保存的数据。扩展不建自己的表，也不写 SQL |
| `sections` | 对话怎样切成段（[长对话：按段存取](app-architecture.md#长对话按段存取)）。只是索引，丢了会重新建 |
| `receipts`、`attachments`、`meta` | 命令回执（去重）、附件、Host 编号与序号 |

- **序号**：每次写入在一个事务里，改动的行带同一个新序号 `seq`，提交后作为一组变化推送。客户端记住最后的序号，重连时只取更大的部分。
- **删除**：条目只做标记（`deleted`）；删除对话时内容都删掉，只留下带 `deletedAt` 的记录，这样增量同步也能传达删除。
- **记录格式的演进**：只加可选字段，读取时按默认值处理；必须改变已有字段的含义时给记录加版本号 `v`，在 store 读取处用一个纯函数转换，不批量迁移数据。

### 条目种类

| 种类 | 内容 |
|---|---|
| `user`、`assistant` | 消息；`assistant` 的 `phase` 为 `commentary`（过程说明）或 `final` |
| `reasoning`、`plan`、`todo` | 思考摘要、提出的计划、待办列表 |
| `command`、`file_change`、`search`、`web` | 命令、改动的文件、读取与查找文件、联网 |
| `subagent` | Agent 自带的子代理，它的条目挂在下面；在后台继续时带 `background: true` |
| `tool` | 其他工具（含 MCP），认不出的也归这里 |
| `request` | 等待回答的请求：权限（`permission`）、提问（`question`）、计划确认（`plan`） |
| `compaction`、`notice`、`error` | 上下文压缩、提示、失败 |
| `x.<扩展名>.<种类>` | 扩展自己的条目 |

工具类条目都保留原始工具名 `tool` 与输入 `input`。客户端遇到不认识的种类按通用样式显示。状态：`running`、`completed`、`failed`、`interrupted`；请求为 `pending`、`answered`、`cancelled`、`expired`（Host 重启后无法再回答）。

**请求的回答**

- 权限统一为 `allow`、`allowForSession`、`deny`。拒绝可以带 `message` 告诉 Agent 改做什么；批准计划可以带 `permissionMode`，之后按它继续。
- 提问带 `asMessage` 时，Agent 并不在等：回答由 Host 作为用户的下一条消息发出。这种提问不随这一轮结束而取消，重启也保留；用户直接发来的下一条消息、或在卡片下面写的回复，也算回答了它。

### 为以后保留的数据

有些数据现在没有功能使用，但只能在发生时记下，错过就补不回来，**不要当成无用字段删掉**：按模型拆分的用量，执行的版本与设置，原生轮次位置，首个输出时间与耗时，发送的设备，谁停止或回答，消息是插话还是排队，条目的结束时间，失败的原生错误码，附件的 SHA-256。它们在记录的 JSON 里，不占固定列。

### 失败、用量与发送者

- **失败类别**：`usage_limit`（带 `resetAt`）、`context_full`、`truncated`（回答停在输出上限）、`auth`、`model`（模型不存在或无权使用）、`provider`、`transport`、`refused`、`session`（原生会话无法续接）、`host_restart`、`unknown`。`usage_limit`、`auth`、`model`、`host_restart` 失败与停下一样，让排队的消息暂停。
- **用量**：只包括经过 Host 的工作；统计记在 `usage` 扩展自己的账上，删除、分出对话都不改变它。
- **发送者**（`from`）：`user`、`agent`（带 `conversationId`，别的主机加 `machine`）、`extension`（带 `name`）。扩展替用户发出、却不是用户打的字，在 `user` 上加 `via`，其中用户自己写的部分记在 `typed`。App 发来的有 `client`，导入的会话没有。显示见 [relayed-messages.md](relayed-messages.md)。

### 存储与清理

每类数据保留多久，都由 Host 自动清理：

| 数据 | 保留多久 | 什么时候清理 |
|---|---|---|
| 对话记录 | 对话在就留着，归档的也留着；删除对话时连同子对话一起删，只留删除标记 | 删除对话时 |
| 文件快照 | 一轮的快照留 30 天；归档满 7 天删掉它的全部快照（子对话跟着父对话算）；删除对话时马上删；还原前预览用的留 1 小时 | 启动 10 分钟后一次，之后每天一次，见 [branching.md](branching.md#文件快照) |
| 附件 | 有消息引用就留着；没有引用的，上传满 1 小时后删；在草稿里的，最后一次标记（`attachments.hold`）30 天后删 | 每小时 |
| 运行时版本 | 当前版本和上一个版本 | 每次更新确认时，由启动器删除 |
| 回执、已结束的任务 | 回执 1 天，任务 7 天 | 每小时 |
| 原始记录 | 7 天 | 打开 `ORZEN_TRACE` 时 |

## 内核

### 启动与重启

启动的顺序（`main.ts`、`app.ts`）：

1. **先绑定端口**：第二个 Host 在这一步退出，不碰共享数据。
2. **结束上次留下的 Agent 进程**（`agents/processes.ts`）：Host 被强制结束后，Claude Code 会继续做几分钟，新 Host 又续接同一个会话，两边就做同一件事（2026-12-12 实测）。
3. 加载扩展，等启动器确认，开放连接。
4. **处理没做完的轮次**：以 `host_restart` 记为失败（有人停过的记为停止），待回答的请求标为 `expired`。别的对话或扩展发来、还没交到 Agent 的消息退回队列，启动后重新开始；用户自己发的则失败，App 断线时已经把原文还给了用户。
5. 每个被结束的轮次照常发出 `turnEnded`，由 automation 安排继续；然后启动任务执行器、连接其他主机。

关闭时先不再接新连接，停任务与 Agent，再断开其余连接，每步最多 5 秒；启动器一分钟后强制结束。轮次要在关闭 Agent 会话**之前**以 `host_restart` 结束，否则会被记成 Agent 失败，重启后不会自动继续。续接的规则和关闭顺序的来由见 [host-updates.md](host-updates.md)。

没有处理的异步错误只记日志，Host 继续运行；未捕获的同步异常会让 Host 退出，由 LaunchAgent 或 systemd 重启。

### 状态转换

`core/transitions/` 的每个函数在一个写入事务里运行，运行器和服务只调用它们。对话状态统一推算：有待回答的请求为 `waiting`，有运行中的一轮为 `running`，否则为 `idle`。

子对话不是用户正在看的地方，所以它有待回答的请求时，最上层的对话里同时出现一份副本（`forwardedFrom`、`forwardedTo`），最上层因此显示为 `waiting`。回答副本就是回答原请求，两者一起了结。

#### 主机自己的请求

扩展提问时不给对话（`host.ask(null, …)`），请求就不属于任何对话：只放在内存里、不留记录，推给所有连接，App 放在用户正在看的对话的输入框上方。用它的有：

- **ucu**：认不出对话的系统框。
- **login**：登录到期前 3 天和到期后提醒重新登录，每 6 小时检查一次；之后再问授权码，这台主机上打开登录页会自己完成，其他设备上贴回授权码。测试用替身 `Host/test/fake-login.ts`（`ORZEN_TEST_LOGIN=1`）。

### 运行一轮

- 每个对话最多一个运行器。开始一轮时，按对话当前的 Agent 找到它最近的原生会话并续接，没有就新开。
- **运行中改设置**：权限能当场换的当场换；模型、思考强度、快速模式等这一轮结束再生效。换 Agent 也可以，这一轮用原来的 Agent 做完，下一轮打开新 Agent 的会话，之前的内容由 handoff 交给它，设置回到新 Agent 的默认值。
- **原生会话无法续接时**（失败归为 `session`），同一轮自动换一个新的原生会话：由 handoff 写进对话记录，再发一次这条消息，对话里多一条提示。只试一次，再失败才算失败。现在有两种：Codex 的历史里有模型不接受的内容，发什么都失败；Claude Code 找不到会话记录，它默认删除 30 天没动过的。“Codex 桌面版占用同一线程”不这样处理，直接告诉用户去关掉它。
- 流式文字直接推送给正在查看的客户端，每 400 毫秒写入条目一次；超过 512 KB 的截断后保存。
- 消息 45 秒内交不到 Agent，这一轮失败。App 等一分钟就把原文还给用户，晚于那时再发出去，同一件事会做两遍。
- **会话的工具与说明**在打开时确定。扩展有变化时，会话在下一轮开始前重开；后台还有工作时不重开，等以后的轮次。
- **空闲 30 分钟的会话关闭**（每个是一个进程，Claude Code 约 300 MB）；有待回答的请求、后台工作或自己约的唤醒时不关。同时打开的会话数不设上限。

### 停止

- Agent 收到停止后 15 秒内没有结束这一轮，Host 先记为已停止，再关闭它的进程；之后它报告的任何结果都不改变这一轮，也不进后面的轮次：已经关闭或放弃的会话只能补记它开始过的步骤怎样结束。
- **停止结束这一轮启动的全部工作**：等着的和放到后台的命令、命令里脱离出去的进程、子代理、交给子对话的任务。更早一轮留下的继续，所以按启动它的那一轮区分。等它们真正退出，这一轮才算结束：在那之前它们还会写文件，同一文件夹里别的对话会把这些改动算成自己的。各家留下什么不一样，见 [agents.md 的“停止”](agents.md#停止)。用 `Host/scripts/stop-e2e.ts` 检查（`E2E_AGENT` 选一家，每家约半分钟）。
- 停不下的一种：同一轮里更早、已经结束的命令脱离出去的进程（例如 `nohup … &` 之后命令就返回），Claude Code 不再记得它，也认不出它属于哪个对话（Codex 0.180.0 的命令一结束，它们也跟着没了）。
- **没看到它退出，就当它还在运行**：对话里提示“有工作没有停下”，仍算在后台工作，记录不清；这时回退会被拒绝，不还原文件，再试一次会重新去停（`core/ending-work.ts`、`core/closing-sessions.ts`）。问不出结果、等不到回答也算没看到；只有借用的 Agent 所在的主机不在线时放行，它在这台主机上的命令由这台主机自己结束。没停下时不关会话，否则 Agent 会忘掉哪些工作还在运行；这个记录只在会话确实关掉之后才清。归档也先这样结束全部工作，没停下就不归档，归档后就看不到、停不了了；删除和移动照样结束，没停下只记日志。
- `interrupted` 只用于有人停止的轮次；重启打断的是 `failed`，客户端按失败显示、可以重试。
- 一轮结束时，Agent 留在后台的工作（条目带 `background: true`）不跟着结束，送回的步骤仍归启动它的那一轮；会话关闭或退出时标为 `interrupted`。

### 不用用户也会继续（`continues`）

一轮完成时，对话的 `continues` 记下它接下来自己会继续的原因，列表据此显示为在等、通知不当作“完成”；没有时为 `null`，一轮开始时清空，失败和停止的一轮不记；只有停止时 `background` 照记：更早一轮的后台工作不会跟着停，它还在改文件，对话也不能移走。

| 值 | 原因 |
|---|---|
| `background` | Agent 的会话还有后台工作，完成后它自己开始一轮 |
| `wakeup` | 只剩它给自己约好的唤醒（CronCreate、`/loop`）。唤醒只在 Claude Code 的 Stop 钩子里给出，而且随进程存在，所以这时不关闭会话 |
| `subagent` | 交给子对话的工作还在进行 |
| `reply` | 发给别的对话的消息还没有回话（有扩展标为 `awaiting` 的条目） |
| `queue` | 队列里的下一条马上开始 |
| `follow_up` | Agent 用 `schedule_followup` 约了稍后继续。只记在约下它的那一轮，否则对话会一直显示在等 |

原因结束了却没有开始新的一轮时重新计算。Agent 报告后台工作结束后等 15 秒再算：Claude Code 实测约 1.5 秒后才自己开始一轮。用户自己设的定时消息不算。

### 任务

保存在 `tasks` 表，执行器按最早的到期时间设一个定时器，不轮询。处理函数返回完成、失败、稍后重试或睡到某个时间。

- Host 启动时，运行中的任务重新执行，所以**处理函数要能安全地重复执行**。
- 唯一键保证同一件事只有一个任务。
- Mac 睡眠时定时器不触发，醒来后到期的立即执行；没有对应处理函数的（扩展已关闭）保持原样。

### 扩展

扩展是默认导出 `{name, description?, settings?, setup(host), stop?}` 的模块，内置的在 `src/extensions/<名字>/`，另外可以放进数据目录；加载、设置与通用显示见 [extensions.md](extensions.md)。接口是 `Host/src/contracts/extensions.ts` 的 `HostApi`，下面只写看类型看不出的约定：

- `host.putItem` 只能写自己的种类 `x.<扩展名>.*`，`host.setConversationData` 只写对话的 `ext[扩展名]`。
- `host.send` 以扩展、某个对话的 Agent（`asAgent`）或调用方法的用户（`asUser`）的身份发送。带 `fork` 时把对话到某一轮为止分出为子对话，在里面发这条消息：先记下就返回，分支与打开会话都算这一轮的启动。
- `host.on('conversationArchived')`：归档完，它运行的东西已经终止；`archivedAt` 在那之前就写下。
- `host.on('conversationForked')`：复制的轮次带 `copiedFrom`，按轮次保存数据的扩展据此复制自己的数据。
- `host.hooks.sessionOpen` 加入 MCP 服务、说明、环境变量和要写进原生会话的历史；`before` 为空表示会话不能写入历史。`host.hooks.turnStart` 在一轮开始前补充上下文，等它完成才开始。
- `host.state` 按对话保存的数据以对话编号为所有者，对话删除时一起删除。
- `host.setTitle` 不替换有人改过的标题。

### 原始记录与样例

`ORZEN_TRACE=1` 时，各适配器收发的原生消息按 Agent 和日期写入 `traces/`（长字段截断，单个文件最多 200 MB）。`Host/scripts/record-fixtures.ts` 用真实 Agent 跑一轮，录成 `Host/test/fixtures/` 下的样例，测试回放它们检查映射；Agent 协议变化时重新录制。

### MCP 入口

内核在每个 Agent 会话里加入一个名为 `orzen` 的 HTTP MCP 服务，地址是 `http://127.0.0.1:<端口>/v2/mcp/<令牌>?host=<本机编号>`。

- 令牌是对话编号加签名，所以工具知道是哪个对话在调用。
- **核对本机编号**：别的程序可能占着 `127.0.0.1` 的同一端口，把调用转到另一台主机（2026-12-19 发生过）。编号不对时回 421；macOS 上 Host 另外占住 `127.0.0.1`。
- 标了 `alwaysLoad` 的工具，Claude Code 不藏在工具搜索后面，第一步就能调用；其他 Agent 不看这个标记。
- **长时间运行的工具要有动静**：`tools/call` 用事件流回复，每 20 秒发一次进度或注释。客户端一段时间收不到内容就会放弃（Claude Code 1 分钟，Pi 与 Node 的 fetch 5 分钟），而委派的任务默认要等 20 分钟。
- 只实现工具部分，不提供 GET 打开的推送流。

## 协议

连接 `wss://<主机>:8766/v2/socket`（本机是 `ws://127.0.0.1:8766/v2/socket`，端口以 `ORZEN_PORT` 为准，明文只接本机来的；证书怎样核对见 [connection.md](connection.md#局域网加密)），令牌放在 `Authorization: Bearer <令牌>`，无法设置请求头时用 `?token=`：主令牌，或设备用证书换来的令牌（`POST /v2/session`，见 [connection.md](connection.md#令牌与你的设备)）。每条消息是一个 JSON。

请求 `{"id": 1, "method": "...", "params": {...}}`，回复 `{"id": 1, "result": ...}` 或 `{"id": 1, "error": {"code": "...", "message": "..."}}`。`message` 给人看，App 按 `code` 区分：

| `code` | 含义 |
|---|---|
| `not_found` | 对话、轮次、条目、请求、附件、文件夹或 Agent 不存在 |
| `invalid` | 参数不对 |
| `busy` | 对话正在运行，要先停止；排队的消息已经开始运行 |
| `expired` | 请求已经被回答或取消 |
| `unsupported` | 这个 Agent 或这个对话不支持 |
| `forbidden` | 超出允许的范围，例如浏览个人目录以外的文件夹 |
| `conflict` | 要改的内容在读取之后已经变了 |
| `unknown_method` | 没有这个方法（扩展没有加载时也是这样） |
| `internal` | 其他意外错误，包括 Agent 进程报的错 |

推送：

| `type` | 内容 |
|---|---|
| `changes` | 带 `seq` 的一组变化。对话摘要发给调用过 `sync` 的连接，轮次、条目、任务只发给正在查看该对话的 |
| `delta` | 流式文字，不进数据库，没有序号。`offset` 是这段之前的长度，客户端本地长度不同时忽略，等下一次条目更新 |
| `host` | 扩展增删、或 Host 不重启换上新版本之后，新的 `host` 与 `methods` |
| `requests` | 主机自己的请求有增减时，现在的全部 |
| `extension` | 扩展用 `host.push` 发出的数据 |
| `installs` | 添加服务器的进度 |

- 条目里超过 16 KB 的文字在推送时截断，`truncated` 列出被截断的字段，用 `item.get` 取完整内容。
- **截取文字不切开占两个 UTF-16 单位的字**（“𝕏”、表情），已有的半个字换成替代符号：Swift 的 JSON 解码器遇到半个字就判整条消息无效，2026-12-19 因此有一轮在客户端上一直显示在运行。
- 一个连接积压的推送超过 8 MB 就断开，由客户端重连后取增量。
- 客户端忽略不认识的字段。

`Host/protocol/fixtures/` 是客户端收到的消息样例，Host 的测试按同样的流程生成并逐个比对，Swift 客户端的测试解析同一组文件，**协议变化会先在这里失败**。确认改动后用 `UPDATE_FIXTURES=1` 重新生成，再改客户端。

### 方法：主机、设备与 Agent

标“主人”的只接受主令牌和你的设备。

| 方法 | 作用 |
|---|---|
| `hello {client, language}` | 主机编号、名称、版本、协议版本、序号、可用的方法、这个连接的设备。`update` 是最近一次更新的结果，`updates` 表示能否在使用中更新，`latest` 是已知的最新版本。`language` 见 [host-language.md](host-language.md) |
| `host.update`、`host.updateStatus`、`host.latest` | 更新这台 Host 与进度，见 [host-updates.md](host-updates.md) |
| `host.rename {name}`（主人） | 改这台主机的名字，优先于 `ORZEN_HOST_NAME`，当场推给 App 和其他主机，按旧名字仍找得到 |
| `devices.list`、`devices.invite {id, blob}`（主人） | 连过的客户端；存一份加密的邀请，十分钟内取走一次 |
| `machines.*`（主人） | 加入、撤销、移交密钥、给新服务器的安装命令，见 [connection.md](connection.md) |
| `agents.list {known?}` | 各 Agent 是否装了（`installed`）、是否可用、版本、模型、思考强度、快速模式、权限模式、能力、斜杠命令，和缺什么时的安装与登录命令（`setup`）。带 `known` 且没变化时只回 `{tag, unchanged: true}` |
| `agents.models`、`agents.setModels`（主人） | 模型在 OrZen 里挑选的 Agent 的全部模型与勾选，见[模型的选择](agents.md#模型的选择) |
| `agents.configure {agent, values}`（主人） | 适配器声明的选项 |
| `agents.detect` | 首次启动用：每个 Agent 与 UCU 装了没有、登录没有。只读，不安装、不开始登录 |
| `agents.commands {agent, cwd?}` | 某个工作目录下的斜杠命令，包括项目自己的 Skill（`skill: true`）；输入框里以 `/名字` 开头的消息由 Agent 执行 |

装了但没登录的不算可用；答不出登录没有时算不知道，照常可用。各家怎样判断见 [agents.md](agents.md)。

### 方法：对话

| 方法 | 作用 |
|---|---|
| `sync {since, previews?}` | `since` 之后变化的对话摘要（0 表示全部未归档的），之后持续推送。`previews: false` 不带最后回答的开头，约省第一次同步的三分之一 |
| `conversation.watch {id, since, limit, known?}` | 开始查看：变化不比打开时要给的多（最后至少两段、80 条）就返回增量，否则返回这几段和概况；段还没切好时，变化不超过 500 条返回增量，否则返回最近 `limit` 条（默认 60）、近期与未完成的轮次、窗口之外仍在等待的请求 |
| `conversation.open`、`conversation.unwatch` | 只读取不查看；停止查看 |
| `conversation.outline`、`conversation.sections {id, starts}` | 对话的段，和这些段的内容（一次最多 24 段），见[长对话](app-architecture.md#长对话按段存取) |
| `conversation.inner`、`conversation.find`、`conversation.media`、`conversation.place`、`conversation.prompts`、`conversation.subagents` | 在长对话里按需读取：子代理的步骤、可能含有某些字或图片的段、某一轮在哪、你发过的消息、全部子代理 |
| `conversation.history {id, before, limit}` | 更早的条目 |
| `conversation.update {id, …}` | 改 `title`、`pinned`、`archived`、`read`、`agent`、`model`、`effort`、`fast`、`permissionMode`、`compactAt`（0 或 7 万～200 万，`null` 去掉）、`notifications`（`default`、`needs_you`、`off`）；带 `forAgent` 时，对话已换成别的 Agent 就报 `conflict`，什么都不改 |
| `conversation.rewind`、`conversation.rewindPreview`、`conversation.fork` | 回退与分出新对话，见 [branching.md](branching.md) |
| `conversation.delete {id}` | 删除对话及其子对话，见下文 |
| `conversation.move {id, cwd}` | 把顶层对话移到另一个文件夹，见下文 |
| `project.delete {cwd}` | 删除在这个文件夹开始的全部对话（含已归档）；文件夹与里面的文件不动 |
| `conversation.archived {before, limit, known?}` | 已归档的对话，从新到旧分页 |
| `message.send`、`turn.interrupt`、`queue.remove`、`queue.resume` | 发送见下文；停止时排队的消息随之暂停 |
| `request.respond {itemId, answer}`、`requests.list` | 回答请求（可以是上层对话里的副本），请求没有提供的回答报 `invalid`，请求继续等；主机自己的请求 |
| `attachments.hold {ids}` | 这些附件还在草稿里没发出，清理时留着 |
| `item.get`、`task.cancel` | 完整条目；取消等待中的任务 |
| `<扩展名>.<方法>` | 扩展注册的方法 |

**未读**：没有 `readAt`，或 `activityAt` 晚于 `readAt`，所有设备同步。

**删除对话**：正在运行时拒绝（`busy`）。各 Agent 自己的原生会话一起删掉，包括回退的分支和导入时的原会话；别的对话还持有的不删，删不掉的写进日志。从对话记录删掉起到会话删完，这些会话不能导入；早就开始、还没写完的导入到最后也会被拒绝（`DeletingSessions`）。工作目录里的文件保留。

- Claude Code：连同子代理记录、`file-history/`、`session-env/`，先等仍在运行这个会话的进程退出。
- Codex：`thread/delete`；还被分支引用的、或旧版本不支持的，改为归档。
- Pi：删会话文件。
- 经 ACP 接入的：Agent 声明了 `session/delete` 就用它（OpenCode 2.6.4，自己配置的看各家），否则用它自己的办法（`AcpAgentConfig.deleteSession`），两样都没有的留着，记为跳过。用真实程序的检查是 `scripts/delete-e2e.ts`。
  - Antigravity：官方命令 `agy conversations clean --yes <编号>`，连同它的子代理（1.5.19 起）。不带编号时这条命令按时间和大小清理，所以编号不完整就不执行；更早的版本会把这几个词当成消息，也不执行。它只删会话，Agent 写在自己草稿文件夹（`scratch/`）里的文件还在（1.6.4，2026-12-28）。
  - DeepSeek Harness 没有删除的办法（0.3.0-rc.4、0.4.0-rc.1）：删它的会话文件夹、它开的子代理的，和标题缓存 `storages/session_projcache/sessions/<编号>.json`（里面有用户的话），以及写到一半被结束时留下的 `.<随机编号>.tmp`，按开头记的建立时间和文件夹认，和另一个会话分不清时留着。子代理的会话不能单独导入，所以不会有别的对话单独用着它。同一编号有几份时的选法与 Pi 相同（`agents/session-copies.ts`），分不清就不删。子代理的会话只删同一台主机的，别的主机的和分不清归谁的留着，记进日志；文件夹或会话文件没有权限读时什么都不删，不当成不存在。删之前拿到它的写锁，别的进程在用就不删；写锁靠 perl，没有 perl 的主机（Windows）删不掉，记进日志。
- 借用的：请出借的主机按同样的做法删它那里的会话；连不上、说不出有没有时不删，记进日志（见 [connection.md](connection.md#会话与文件夹)）。

**移动对话**：正在运行时拒绝，同一文件夹里的子对话跟着走，各 Agent 的原生会话也移过去。有一个没移成，就把已经移过去的移回，整次报错（`conflict`，说明是哪个 Agent、为什么），对话留在原来的文件夹。返回里的 `failed` 因此总是空的。

- Claude Code 与 Pi：把会话文件移到新文件夹对应的目录。
- Codex：按线程开始时的文件夹列出线程，续接时换文件夹也不变，所以在新文件夹里分支出一份副本接着用，原线程归档。副本读原线程的历史，删除对话时先删副本。
- 经 ACP 接入的：会话不搬，也不算失败，下一轮用原来的会话编号和新文件夹续接。
- 借用的：请出借的主机把会话移到新文件夹对应的借用目录；连不上或找不到会话算没移成。
- 聊天移走后留下的文件夹由 `chats` 扩展整理：没有文件就删掉，有就移到新文件夹下的 `OrZen Chats/<原名>`。

### 发送消息

`message.send {requestId, conversationId | create, text, attachmentIds, delivery}`，文字最多 12 万字。

- `requestId` 由客户端生成，重发直接返回第一次的结果，不会重复运行。
- 新对话传 `create: {agent, kind, cwd?, model?, effort?, permissionMode?}`。对话、第一轮和消息记下后就回复，不等 Agent 启动；之后启动失败的记为这一轮失败。`chat` 由 Host 在聊天根目录下建文件夹。
- 正在运行时，`delivery` 为 `queue` 排队，`steer` 插入当前一轮，`auto`（默认）在 Agent 支持时插话、否则排队。
- 一轮结束后按顺序开始下一条排队的消息。停止会暂停队列，直到 `queue.resume` 或再次发送；暂停的队列清空后，暂停随之解除。

附件走 HTTP：`POST /v2/attachments`，请求体是文件内容，`X-File-Name` 为 URL 编码的文件名，单个不超过 1 GB，上传不设超时（经远程路线的大文件要传很久）。`GET /v2/attachments/<编号>` 支持 Range 与 HEAD。

`GET /healthz` 不需要令牌，返回主机编号、名称与版本。启动器确认新版本之前，所有请求回 503。

## 验证

`scripts/test-host.sh [文件名里的词]`。下面的脚本在临时端口与目录上用真实 Agent 和现造的内容运行，不影响正在用的 Host，会花少量额度；用 `node --disable-warning=ExperimentalWarning Host/scripts/<名字>` 运行。

| 改了什么 | 脚本 |
|---|---|
| 某家的适配器 | `claude-e2e.ts`、`codex-e2e.ts`、`pi-e2e.ts`、`acp-e2e.ts`：权限、插话、停止、重启后续接、用量、MCP 工具 |
| 单次生成、标题、命令、导入、防睡眠 | `features-e2e.ts`、`titles-e2e.ts`、`sessions-e2e.ts`、`harness-config-e2e.ts` |
| 换 Agent 时写入历史 | `replay-e2e.ts`，ACP 的用 `acp-replay-e2e.ts` |
| 回退与分支；旁问 | `branching-e2e.ts`；`aside-e2e.ts` |
| 压缩；额度 | `compaction-e2e.ts`；`limits-e2e.ts` |
| 委派；后台命令 | `orchestration-e2e.ts`；`background-e2e.ts` |
| 插话 | `steer-e2e.ts`（操作有没有做完、消息等了多久，约 3 分钟）、`late-join-e2e.ts`（一轮快结束时加入） |
| `continues`；对话之间的回答 | `continues-e2e.ts`；`waiting-e2e.ts`（约 4 分钟） |
| 协作工具返回的内容 | `teamwork-e2e.ts`：各家认领任务、开对话、标完成，打印返回了多少字，每家约一分钟 |
| 启动、关闭、续接 | `restart-e2e.ts`：更新和强制结束后，每个对话始终只有一个进程、自动接着做；`borrowed-restart-e2e.ts`：借用的主机重启 |
| 借用 | `borrow-e2e.ts`、`remote-claude-e2e.ts`；后台命令 `remote-commands-e2e.ts` |
| 更新与回滚 | `update-e2e.ts`，不需要 Agent |
