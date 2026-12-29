# Agent 适配层

每家 Agent 怎样接进 Host：共用的接口，各家的启动、续接、权限、用量与实测到的行为。改 `Host/src/agents/`、升级某家 Agent 或加一家之前先读；改了其中的做法，或升级后重新测过，就同时更新。Host 本身见 [host.md](host.md)。

## 共用的部分

- **接口：** 适配器实现 `AgentDriver`（探测状态、打开会话）与 `AgentSession`（发送、插话、停止、修改设置、关闭），见 `contracts/agents.ts`。Agent 的输出转成统一事件：条目、流式文字、请求与取消、一轮结束、信息、适配器状态、会话结束。工具按名字归入统一的条目种类（`agents/tools.ts`，各家共用）。
- **探测：** 要启动进程或发请求，结果由 `ProbeCache`（`agents/status.ts`）保存 5 分钟。成功过的 Agent 探测失败时先返回上次的结果、30 秒后重试，连续失败 10 分钟才报告不可用，因为多半是主机忙或刚醒来；程序已经不在的立即报告。从未成功过的也立即报告。
- **默认权限：** 每家有权限模式的 Agent 都有选项 `defaultPermissionMode`（设置里每个 Harness 的“默认权限”，按主机保存），新对话、导入的对话和子代理换 Agent 时没有指定权限就用它。初始值都是不询问（用户 2026-11-02 定）：Claude Code、Antigravity、OpenCode、DeepSeek 是 `bypassPermissions`，Codex 是 `full-access`，Pi 是 `default`。旁问跟着原对话的权限（见 [aside](host-extensions.md#aside)）。已有对话保持原来的权限。
- **选项：** 适配器用 `AgentDriver.options` 声明它在这台主机上怎样运行，格式与扩展的设置相同；`agents.configure({agent, values})` 修改（只限主令牌和你的设备，`null` 恢复默认），值存在 `state`（`host` / `agent-options`）。
- **模型的标记：** `light` 表示又快又便宜、适合起标题这类小事，按档位名认（`agents/light.ts`）。`runs` 表示它现在代表列表里的另一个模型：Claude Code 的“默认”按说明开头的模型名（例如“Opus 5.6 · …”）找到同名的那一项，App 据此显示实际的模型。
- **回到默认模型：** 不带模型续接时，Claude Code 2.1.353、Codex 0.179.0、Pi 1.10.0 都沿用会话上次的模型（2026-12-20 实测），所以对话改回“默认”后，适配器自己读出这一家配置的默认模型再明确交给它。
- **能力：** `AgentCapabilities` 里没有声明的按不支持处理。`import`（能列出并导入原生会话）由 Host 按有没有 `listSessions` 与 `readSession` 填写。
- **对话编号：** 内核把 `ORZEN_CONVERSATION_ID` 交给每个 Agent，命令和 MCP 服务据此知道自己属于哪个对话，例如 UCU 的授权卡。Claude Code、Pi、ACP 放在进程环境里。Codex 所有对话共用一个进程，所以放进每个线程的 `shell_environment_policy.set`（给命令）和每个 MCP 服务的 `env`（OrZen 自己的，和 Codex 配置里的）：前者到不了 MCP 服务，缺了它 UCU 的请求认不出对话、推不到手机（2026-12-17，Codex 0.178 实测）。Host 的主令牌不传给 Agent 进程。
- **借给别的主机：** 各家怎样关掉自己的文件与命令工具，见[借用另一台主机上的 Agent](connection.md#借用另一台主机上的-agent)。

## Claude Code

### 启动与消息

- 经 Agent SDK 的 `query()` 运行用户自己的 `claude`：环境变量取自登录 shell，加载用户、项目、本地三层设置，系统提示词用 `claude_code` 预设再追加 Host 与扩展的说明。Host 自己的 MCP 服务（`orzen`）受信任，工具直接允许。
- 每个对话一个长期运行的进程，以流式输入接收消息；新会话的编号由 Host 生成，之后用 `resume` 续接。图片作为内容块发送，其他文件写成 `@"路径"`，扩展补充的上下文作为单独的文字块放在前面。
- 以 `--thinking-display summarized`（SDK 的 `extraArgs`）启动：不加时交给程序的思考没有文字（2.1.308 实测）。思考开不开仍按用户的设置。
- 工具的参数边生成边到，`PartialInput` 把已经完整的顶层字段先交给条目，所以步骤一出现就带文件名；超过 4000 字还没完整的字段等整段到来。
- 续接一个上次被切断、有命令在后台的会话时，Claude Code 先为“那条命令已停止”单独跑一次（2.1.345）。这个结果的来源是 `task-notification`，不当作这一轮的结束，否则发消息的一方会收到“没有回答”（2026-12-12 出过两次）。

### 插话（`joined.ts`）

用户的插话，和别的对话发来进入这一轮的消息，按主循环有没有工具调用在写、在跑或排队分两种送法：

- 没有调用（在写文字或思考）用 `priority: "now"`：马上中止正在写的文字。被打断的那一段以 `aborted_streaming` 或 `aborted_tools` 结束，这个结果不结束这一轮；用户停止时同样的结果才结束这一轮。
- 有调用用 `"next"`：这一条回复里的调用全部做完，再在下一次请求模型前收下消息。这时用 `"now"` 会取消调用，并对模型说成“The user doesn't want to take this action right now. STOP…”，模型以为用户拒绝而停下来等；正在写的调用整个丢掉，也不告诉模型（2.1.337 到 2.1.345 都一样；2026-12-12 一天有 87 个调用被取消，24 个说成用户拒绝）。

用 `"next"` 等着的消息每秒查看一次挡住它的调用：

- 子代理马上转到后台（`backgroundTasks`）；前台命令跑满 10 秒转到后台，不到 10 秒的多半快结束，不转。
- 转不了的（外接工具、借用的主机上的命令）最多等 2 分钟。
- 在等用户回答或授权的：用户自己发来消息时马上撤回，别的对话发来时等 2 分钟再撤回。撤回的结果写明用户没有拒绝。
- 2 分钟后还挡着的才中断：用 `cancelAsyncMessage` 取回消息，换一个新编号以 `"now"` 重新发送，前面说明是 OrZen 为送达消息中断的、没做的要重做。原编号重发会被当成重复而静默丢掉（2.1.345 实测）。

命令因插话转到后台时，Claude Code 写的是“用户手动转到后台”。`PostToolUse` 钩子用 `updatedToolOutput` 改成真实原因，写进命令输出里；放在钩子的 `additionalContext` 里，8 次有 5 次 Haiku 把后面的消息当成工具输出夹带的文字而不理会。用户的插话带 `origin: {kind: "human"}`，原因相同。

一轮最后的回答写完、结果还没报回时插进来的消息，Claude Code 会在结果之后单独再跑一次。适配器按 `command_lifecycle` 和 `user_message_uuids`（SDK 的类型里没有）记下哪些插话还没开始处理；还有没处理的，这一轮不结束，等它回答完再结束，回答就照常送给发消息的一方。压缩进行中插进来的见 [compaction.md](compaction.md#压缩时加入的消息)。

停止时，还没开始处理的插话用 `cancelAsyncMessage` 取出来，否则它会在停止之后自己跑一轮。没被读到的消息（`messageRead`）记在原生会话的 `unread` 里，由[内容交接](host-extensions.md#handoff)随下一条消息带上。

### 后台工作与子代理

- 转到后台的命令和子代理（包括 Claude 自己用 `run_in_background` 开的），条目保持运行中并带 `background: true`，由 `task_notification` 结束；之后 Claude Code 通常自己开始一轮处理结果。会话里有没有后台工作看 `background_tasks_changed`（不算 `ambient` 的）。
- 做完的后台子代理被主循环用 SendMessage 叫起来时，`task_id` 不变，`tool_use_id` 却是 SendMessage 那次调用的（2.1.318 实测）。适配器按 `task_id` 记回原来的子代理条目；Host 重启后从会话记录旁边的 `subagents/agent-<task_id>.meta.json` 读 `toolUseId`。
- 子代理进度摘要（选项 `progressSummaries`，默认关）：打开时最多约 30 秒发来一句它在做什么。默认关是因为由程序打开时，它总是复制子代理的对话、用子代理自己的模型写（一次约读 2.5 万缓存 Token），而且只写英文（2.1.318 实测）。

### 用量、额度与失败

- 用量取 `modelUsage`（按模型累计，含子代理与压缩），每轮取与上一轮的差值；累计值存在原生会话上，续接后接着算。`usage` 字段只含主循环，不用。
- 压缩：`compacting` 状态到 `compact_boundary` 是同一条 `compaction`。上下文用量在一轮结束后和压缩点之后各读一次，一轮中途压缩完就能看到新的值。
- 每轮记的型号取会话的 `model`：切换后立即是新选的，之后以每轮开头 `init` 报的为准；Claude Code 自己开始的轮次也先报 `init`（2026-12-26 实测）。切到默认时先为空，等它报出来。借用别的主机的会话同样更新。
- `rate_limit_event` 为 `rejected` 且没有使用额外用量时记下重置时间，这一轮失败时归为 `usage_limit`；认证类错误归为 `auth`，`model_not_found` 归为 `model`。
- 会话记录闲置 30 天（`cleanupPeriodDays`）会被 Claude Code 删掉，续接时的“找不到会话”归为 `session`。
- 额度与重置的读法和频率见 [limits.md](limits.md) 与 [limits 一节](host-extensions.md#limits)。
- 探测与读额度都用一个永不产生消息的输入启动 `query()`，不向模型发请求。各模型的默认思考强度只从设置里读：把空闲会话切换到要用额外用量的模型（Fable 5、Fable 5.1）会向模型发一次请求并计费（2.1.345，2026-12-11），所以探测不切换模型。

### 权限

- `canUseTool` 转成请求：AskUserQuestion 是提问，ExitPlanMode 是计划确认，其他是权限。选“本对话允许”时放行 Claude Code 建议的规则，请求里的 `sessionRules` 是这些命令的开头；Host 把建议里的保存位置改为 `session`，因为原本多是项目的本地设置。
- 完全放开时 Claude Code 仍会为自己的 `rm` 检查询问（目标在运行前无法确定，或指向 `~` 这类目录；原因以 `Dangerous rm operation` 开头）。这类询问不发给用户，直接拒绝并把原因交给模型，让它写明路径再执行，与 Codex 在 `never` 策略下拒绝 `rm -f` 相同。用户自己设的 ask 规则和其他检查（如写 `.git`）照常询问。`CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS` 在注册了 `canUseTool` 的会话里不起作用。
- 一轮进行中改的模型和思考强度等这一轮结束再改；权限模式马上改。启动时总是带 `allowDangerouslySkipPermissions`，不带时以其他模式启动的会话切不到“完全放开”。

### 特意的设置

- **客户端名：** SDK 默认把请求标为 `sdk-ts`，按约 1.7 倍计入 5 小时额度（[claude-code#97074](https://github.com/anthropics/claude-code/issues/97074)）。选项 `entrypoint`（默认开）带上 `CLAUDE_CODE_ENTRYPOINT=<名字>`，做法与 T3 Code 的修复（[#25597](https://github.com/pingdotgg/t3code/pull/25597)）相同。名字在身份设置里（`ORZEN_CLAUDE_ENTRYPOINT`，默认 `orzen`）。
- **关掉自带的跨会话发消息：** Host 启动的 Claude 都带 `CLAUDE_CODE_HARBOR_KITE=0`（`mcp.ts`）。这套功能只看得到此刻在运行的 Claude 进程，名字也是它自己起的，容易发错，所以对话之间只经 OrZen 的工具。2.1.318 实测：会话列表工具消失、不再建收件端口，给自己子代理续发消息照常。这是没写进文档的开关，升级后要检查：带着它以 `--input-format stream-json --output-format stream-json --verbose` 启动并发一条消息，初始化消息的 `tools` 里不应有 `ListAgents`，`/tmp/cc-socks/` 里不应有它进程号的收件端口。
- **项目记忆：** `memoryFolder(cwd)` 给出它的 auto memory 文件夹，见 [memory](host-extensions.md#memory)。

## 停止

用户停止一轮后，各家自己只停一部分（2026-12-28 用真实的程序量出）。其余由适配器结束，规则见 [host.md 的“停止”](host.md#停止)：

| Agent | 自己停下的 | 留下的，以及怎样结束 |
|---|---|---|
| Claude Code 2.1.358 | 等着的命令、子代理 | 后台命令用 `stopTask`。命令里脱离出去的进程，关闭会话也不会结束：每条命令的 shell 是一个系统会话的首进程，里面每个任务又各有进程组，所以按系统会话找（`claude/shells.ts`）。有更早一轮的子代理还在运行时，分不出命令是谁启动的，就不按系统会话结束，只停后台任务 |
| Codex 0.180.0 | 只有模型 | 正在等的命令、后台命令、子代理全都继续，退订线程后也是。逐个用 `turn/interrupt` 停子代理，用 `thread/backgroundTerminals/terminate` 结束命令（`codex/work.ts`）。一轮做完后还在运行的后台命令，它的会话不报，对话显示空闲 |
| Pi | 等着的命令 | 转到后台的命令，由 `background-bash.ts` 在这一轮中止时结束 |
| DeepSeek 0.3.0-rc.4 | 等着的命令 | 后台命令、子代理继续，没有办法单独结束，也分不出属于哪一轮。停止就结束它的进程，**更早一轮的后台工作也一起结束**；下一条消息续接会话 |
| Antigravity 1.6.4、OpenCode 2.6.4 | 全部 | 无 |

## Codex

### 启动与消息

- 所有 Codex 对话共用一个用户自己的 `codex app-server`（标准输入输出，每行一个 JSON），通知与请求按线程编号分发；登录、配置、技能与 MCP 都和终端一致。Host 关闭时必须结束它，否则它继续占着线程，下一个进程无法续接（`already has an active writer`）。更新 Codex 后，等没有会话时才换新的进程。
- 输出只在 LF 处分行：Node 的 `readline` 也会在 U+2028/U+2029 处断开，而它们可以出现在 JSON 字符串里。
- 说明作为 `developerInstructions`，MCP 服务作为线程的配置覆盖。Codex 默认一分钟就结束 MCP 工具调用，Host 自己的服务放宽到一小时，委派的任务需要。
- 关闭会话时连同空闲的子代理线程一起退订：运行过 code_mode 的子代理在父线程退订后仍留在内存里、占着 MCP 进程（0.178.0、0.179.0 的缺陷，2026-12-20 实测）。
- 单次生成用不保存的临时线程（只读、不审批）。

### 插话（`turn/steer`）

- Codex 写完一个工具调用才发出条目。正在写时插话会中止这次回复，写了一半的调用丢掉、从头重写（0.174.0 实测：200 行的文件写到 283 个 Token 时被重写）。所以没有进行中的条目时，插话先留在适配器里，下一个条目开始就送出。
- Codex 那一轮刚结束、Host 还没收到通知时插进来的消息被拒（`no active turn to steer`，实测在回答写完后约 30 毫秒内）。适配器用 `turn/start` 再开一轮发出去，Host 的这一轮接着它，等它结束才结束。

### 权限、请求与提问

- 权限模式 `default` 按 `config.toml`；`read-only`、`auto`、`full-access` 分别对应 `on-request`/`read-only`、`on-request`/`workspace-write`、`never`/`danger-full-access`，改了要重新打开会话。模型与思考强度随下一轮生效。
- 命令、文件修改、权限的审批和 `request_user_input` 转成 Host 的请求；Codex 自己了结的（`serverRequest/resolved`）从客户端撤下。不属于任何会话的线程的请求直接拒绝。
- 运行其他 MCP 服务的工具前的确认（`mcpServer/elicitation/request`，`_meta.codex_approval_kind` 为 `mcp_tool_call`）和命令审批一样处理。请求里没有工具名，按线程、服务与参数对上刚发出的 `item/started`。`never` 策略不问。
- MCP 服务自己的表单请求转成提问，每个字段一个问题；网址类请求显示链接。一个都不回答即拒绝。Host 自己的服务的请求直接接受。
- 异步提问（`request_user_input_async`）：Codex 不等回答，问题以带 `questions`、`delivery: "async"` 的 `agentMessage` 到达。Host 转成提问（`asMessage: true`），回答作为用户的下一条消息发出。
- 自带的子代理：子线程的审批、提问交给最上层线程的会话，出现在用户正在看的对话里。`spawnAgent` 条目的 `taskName` 取自 `agent_path` 的最后一段，是主 Agent 起的任务名，晚到时随后补上。

### 用量、失败与命令

- 一轮内每次 `thread/tokenUsage/updated` 的 `last` 是一次模型请求，累加得到这一轮的用量和请求次数。
- `usageLimitExceeded`、`rateLimitExceeded` 归为 `usage_limit`，重置时间取已用满的窗口里最晚的 `resetsAt`；`contextWindowExceeded` → `context_full`，`unauthorized` → `auth`，连接类 → `transport`，其余 → `provider`。
- 快速模式：名为 Fast 的服务档从套餐用量里扣得更快、不另外付费。有这一档的模型每一轮都带 `serviceTier`（关为 `default`），免得在 Codex App 里打开的快速留在这里。Claude Code 的快速模式要额外付费（“Fast mode requires usage credits”），不接入。
- `/compact` 用 `thread/compact/start`；`/review` 用 `review/start`（不带文字审查未提交的改动）；`/Skill 名` 把 Skill 作为输入连同其后的文字发出。

## Pi

### 启动与桥接扩展

- 每个对话运行用户自己的 `pi --mode rpc`，登录、模型、设置、扩展与 Skill 和终端一致，会话存在 `~/.pi`。模型写成 `provider/model`，说明文字用 `--append-system-prompt`。启动环境设 `PYTHONUNBUFFERED=1`，否则 Python 的输出在结束前看不到。
- 随会话加载 `agents/pi/extension/` 的三个扩展：
  - `bridge.ts` 把会话的 MCP 服务注册给 Pi（`direct` 暴露），Host 自己的服务超时放宽到一小时（Pi 默认一分钟）。Pi 自己从不询问权限；权限模式 `ask` 时，它在非只读工具运行前弹出确认，由 Host 转成权限请求。
  - `question.ts`：Pi 没有提问工具，这里补一个，名字与参数和 Claude Code 的 `AskUserQuestion` 相同，所以 App 的显示和换 Agent 时的交接都不用另写。
  - `background-bash.ts`：见下面。
- 其他扩展的对话框没有人回答，直接取消。扩展的 `notify` 记成对话里的一条提示；`setStatus` 按键名存到对话的 `agentStatus`，App 显示在输入框下面，会话结束时清除；`setFooter` 在 RPC 方式下 Pi 本身就不处理。

### 后台命令

Pi 的 bash 工具没有默认超时，命令卡住时会话一直等，且模型常把 `timeout` 的秒写成毫秒（`600000` 是 7 天）。上游不改（[#1335](https://github.com/earendil-works/pi/issues/1335)），所以 `background-bash.ts` 用 `agents/background-commands.ts`（借用的 Agent 在这台主机上的命令也用它）替换执行命令的部分，其余保留 Pi 的：

- 运行满 120 秒转到后台继续，工具返回已有输出、编号、进程组和日志路径；以 `sleep` 开头的命令到时间结束。同一文件夹的同一条命令已在后台时拒绝再次启动。
- 有插话时，已跑 10 秒以上的前台命令立即转到后台，前台的 `sleep` 直接结束。
- 命令结束时，模型还在工作就附在它下一个工具结果后面；这一轮结束时还没送到的，等 2 秒收齐，合并成一条唤醒它。每条单独发会排在模型的回答之后，让它反复说“已经解决了”。模型工作时被信号结束的命令（通常是它自己 `kill` 的），只在有别的消息时一起说。
- 日志连续 10 分钟没有增长时唤醒模型查看，之后是第 30、70 分钟。不判定是否卡死：死循环和长计算从 `ps` 分不开，由模型看 CPU 时间、阻塞位置和代码后决定。连续 2 小时没有新输出或输出超过 5 GB 时结束命令；一直有输出的不限时长。
- 整个进程组都退出才算结束。只看外层 shell 的话，模型用 `pkill -f 脚本名` 结束 `python3 - <<'PY'` 时只结束了 shell，python 留下来不再受任何检查。
- `timeout` 小于 10000 按秒；不小于 10000 按写错单位忽略并告诉模型。
- 会话关闭、Pi 收到 SIGTERM 时结束后台命令，Pi 被 SIGKILL 时结束不了。要跨 Host 重启用 `tmux` 或 `nohup`。

### 插话、用量与命令

- 插话用 `steer`。Pi 的运行已经结束、Host 还没结束这一轮时插进来的会留在 Pi 的队列里，混进别的一轮；适配器在结束这一轮之前用 `clear_queue` 取回，再用 `prompt` 发出去，这一轮接着它。
- `prompt` 带 `streamingBehavior: 'followUp'`：Pi 刚好自己开始一轮时，不带会被拒绝。
- 过滤不可能的用量（`extension/usage.ts`）：Pi 用“窗口减去上次报的用量”作为下一次请求的输出上限，最少给 1。中转服务给一条回复报出超过窗口的用量（窗口 104 万报了 880 万）后，这个对话之后每一轮都只说出一个词就停。现在报的总量超过窗口就改成没有用量，原数记进日志 `pi.usage.implausible`；已经存下这种回复的旧会话，每次请求前同样处理。
- 一轮的结果按最后一条回复算：因输出上限停下（`length`）记为失败、类别 `truncated`。Pi 以文字报告失败，按内容归类。
- 思考强度按 Pi 的规则算：没标 `reasoning` 的模型没有；标了的，`thinkingLevelMap` 里设为 `null` 的级别不提供，`xhigh`、`max` 要显式映射才有。
- 自动压缩在上下文超过“上限减 `compaction.reserveTokens`（默认 16384）”时进行，保留最近 `compaction.keepRecentTokens`（默认 20000）；上限取模型的 `contextWindow`，没写时按 128000。在 `~/.pi/agent/settings.json` 或项目的 `.pi/settings.json` 里改，也能按模型分别设。
- `/compact` 用 RPC 的 `compact`；会话太短 Pi 不压缩时，这一轮正常结束并记一条提示。`/reload`、`/mcp`、`/settings` 是终端界面自己的命令，RPC 没有；`/reload` 由桥接扩展注册的同名命令代替，Host 单独发出（前面不带交接等上下文，否则 Pi 认不出是命令）。桥接扩展只随 Host 启动的 Pi 加载，不和终端里的冲突。
- 单次生成：`pi -p --no-session --no-tools --no-extensions`，标准输入要关闭，否则一直等待输入。

## ACP Agent

支持 [ACP](https://agentclientprotocol.com) 的 Agent 都走 `agents/acp/` 这一个适配器。Antigravity、OpenCode、DeepSeek 是内置的，不论装没装都在 `agents.list` 里；没找到时最多每 30 秒再找一次（`agents/late.ts`），之后装上不用重启 Host。各家和通用做法的不同写在 `AcpFlavor`（`flavor.ts`）。

别的 ACP Agent 用环境变量 `ORZEN_ACP_AGENTS` 配置，编号与内置的相同时代替内置的：

```json
[
  {"id": "claude-acp", "name": "Claude Agent ACP", "command": "node",
   "args": ["/path/to/claude-agent-acp/dist/index.js"], "env": {"CLAUDE_CODE_EXECUTABLE": "/Users/me/.local/bin/claude"}}
]
```

- **进程：** 每个对话一个子进程，标准输入输出上是 JSON-RPC。Host 声明不提供文件读写与终端，Agent 自己读写文件、运行命令。
- **程序自己退出（`exit.ts`）：** 协议库只会说“ACP connection closed”，真正的原因在错误输出里。取出错误那一句显示给用户，`flavor.exited` 把认得出的情况说成中文；什么也没说时写名字、版本和退出码。错误输出先去掉颜色、密钥和它引用的配置内容再显示和写日志：OpenCode 1 会把读不了的配置文件整份打印出来。App 只显示失败原因的第一行，所以原因写在一行里。
- **续接：** 支持 `resume` 时用 `session/resume`；只支持 `loadSession` 时用它，重放的历史 Host 已有，直接丢弃；都不支持时新开会话。
- **历史导入（`history.ts`）：** 握手里同时声明 `sessionCapabilities.list` 和 `loadSession` 就支持导入。列表读完分页，目录路径的百分号编码要还原；正文收集 `session/load` 重放的内容，过同一套映射。连续导入复用一个进程，空闲 30 秒退出。ACP 没有归档。
- **MCP 服务：** 随会话传入；HTTP 服务需要 Agent 声明 `mcpCapabilities.http`。
- **文字没有结束标记：** 一段文字在工具调用、思考或这一轮结束时结束。
- **权限请求：** 允许、本会话允许、拒绝对应 `allow_once`、`allow_always`、`reject_once`；停止时未回答的回复 `cancelled`。
- **插话：** Agent 声明 `_meta.steering.supported` 时用扩展方法 `_session/steering` 插入当前一轮；没有声明的由 Host 排队到这一轮之后。
- **模型、模式和命令：** 来自最近一个会话的报告，存在数据目录的 `acp/<Agent>.json`。新报告里没有模型时保留原来的：Antigravity 1.5.25 启动时连不上谷歌就报空列表，同一个进程里不再补（2026-12-07）。还不知道任何模型时，探测会开一个会话来读，每个 Host 进程只开一次，工作目录是 `acp/<Agent>-models`；能删的随即删除，不能删的（没有声明支持的自配 Agent）在那里留一条空会话，不出现在导入列表里。
- **思考档位：** Agent 只报告当前模型的，驱动按模型记下各自的。
- **完全放开：** 这三家都没有不询问的模式。会话停在它们自己的模式（Antigravity 默认、OpenCode build、DeepSeek 不选），审批请求由 OrZen 直接允许，提问仍交给用户。一轮进行中切进或切出马上生效，会话自己的模式等这一轮结束再改。
- **验证：** `Host/scripts/acp-e2e.ts` 用真实的 Agent（`ACP_AGENT=antigravity`，别的用 `ACP_COMMAND` 给出命令）跑写文件、Host 工具、提问、插话、排队、停止、续接。

## Antigravity

走谷歌给第三方界面的正式入口：命令行的 ACP 服务 `agy acp`（`agents/acp/antigravity.ts`）。只用谷歌认可的做法：以 OrZen 自己的名字握手，不冒充别的编辑器，不取登录凭据，不读它的私有数据库。

- **安装与登录：** 用户自己的 `agy`，官方脚本装在 `~/.local/bin`；在终端运行一次 `agy`，在浏览器里登录。是否登录用 `agy login --status` 看（1.5.28 起；更早的版本看它存登录的文件或钥匙串条目在不在）。谷歌要求验证账号时，agy 只回答一行“⚠ Verification Required”，Host 把这一轮记为失败（`auth`）并写明怎样验证；额度用完也是写在回答最后一行，按 `usage_limit` 处理。
- **版本：** 它默认在后台替换自己，一周三到五版。Host 启动它时带 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 和 `--disable-telemetry`，更新在设置里手动做。
- **插话：** 1.5.0 起，一轮运行中再发一条 `session/prompt` 就并入这一轮，几条都返回后这一轮才结束。
- **提问：** 它用自己的 `ask_question` 工具，发出后这一轮就结束，把问题再写成一段文字，等用户的下一条消息作为回答（1.5.17 实测）。Host 转成“作为下一条消息回答”的提问，工具调用和那段文字都不显示；导入历史时保留那段文字，免得少了提问内容。借用权限请求、编号以 `interaction_` 开头的提问也照样转。
- **Host 的工具（MCP）：** 它没有声明支持 HTTP，但能用，照样传入。它会丢掉说明加参数超过约 1,280 字节的工具，所以“给其他对话发消息”“定时任务”“委派任务”的说明保持在 1,150 字节以内（所有 Agent 共用）。
- **对话说明：** 不认标准的 `systemPrompt`，用握手里声明的 `_meta.antigravity.systemPrompt.append`。
- **全局规则文件：** `~/.gemini/config/AGENTS.md`；它还读 `~/.gemini/AGENTS.md` 和两处的 `GEMINI.md`，已有哪个就写哪个。`~/.gemini/GEMINI.md` 和 Gemini CLI 共用，所以不选它。
- **步骤清单：** 只以 `update_steps` 工具调用出现，转成任务清单。
- **一轮的提示有长度上限：** 1.6.1 超过约 20 万字节就从末尾截掉，用户的消息被截掉后它什么也不答（按字节，不按 Token，2026-12-21 实测）。交接的内容按它截短（`promptBytes`）。
- **`/compact` 单独发：** 1.5.18 带文字时会当成普通消息（2026-11-27）。
- **不用官方参数 `--dangerously-skip-permissions`：** 它对整个进程生效，对话中途改回逐项确认要重启进程。1.5.17 实测两种做法下子代理的命令都马上执行。
- **试权限时项目不要放在系统临时目录：** `$TMPDIR` 里的文件它从不询问，像是“逐项确认”没生效（1.5.29，2026-12-14）。工作目录里外的其他文件和命令，“逐项确认”都问；“自动接受修改”只有工作目录里的文件不问。
- **额度：** 协议不提供。Host 在自己数据目录的空文件夹里运行 `agy -p /usage --output-format json`，它执行自己的命令，不发给模型、不耗额度、不留对话（1.5.19 与 1.5.23 实测，连读二十次额度不变）。账号取自 `agy login --status`，只留不可逆的散列，用来合并多台主机上的同一个账号。平时每 10 分钟读一次，一次约 4 秒；结果存在 `acp/antigravity-limits.json`，读失败或 Host 重启后先用它。没用过的窗口，刷新时间是 1970 年，当作没有。
- **不做的：** 一轮结束后它自己继续的工作、子代理详情（只能读它的私有数据库）。
- **分支：** 用它自己的 `session/fork`，见 [branching.md](branching.md#agent-一侧)。

T3 Code 的接法与此大致相同。不照它的有两处：它取出登录凭据、借谷歌客户端的标识调内部接口读额度，被指出有账号风险（问题单 #42308）；它读 agy 的私有数据库显示子代理详情和用量历史。

测试：`test/antigravity.test.ts` 用替身 `test/fake-agy.ts`。

## OpenCode

走它自己的 ACP 服务 `opencode acp`（`agents/acp/opencode.ts`）。模型、登录、提供方都用它自己的设置。

- 两个主版本是两个 npm 包：第 1 版 `opencode-ai`，第 2 版 `@opencode/cli`。检查更新时按已装的主版本查对应的包，否则会把第 2 版降回去；更新用它自己的 `opencode upgrade`。第 2 版的登录密钥存在它的数据库里而不是登录文件，读额度时两处都找（2.4.5，2026-12-07）。
- 启动时带 `OPENCODE_DISABLE_AUTOUPDATE=true`。
- 协议不收对话说明：写进数据目录 `acp/instructions/opencode-<对话>.md`，用 `OPENCODE_CONFIG_CONTENT` 的 `instructions` 指给它，合并在用户自己的配置之上。
- 全局规则文件是 `~/.config/opencode/AGENTS.md`（有 `XDG_CONFIG_HOME` 时在那里）；这个文件不存在时它读 `~/.claude/CLAUDE.md`。

## DeepSeek

走 DeepSeek Harness（`dsh`，npm 包 `@deepseek-ai/dsh`）自己的 ACP 配置档 `dsh --profile acp`（`agents/acp/deepseek.ts`）。

- 服务地址可以写在 `~/.dsh/profiles/acp/cordis.patch.yml` 的 `llm-deepseek` 条目，指向自己的 DeepSeek 兼容网关（它不许把地址放进 `.env`）；密钥在 `~/.dsh/.env` 的 `DEEPSEEK_API_KEY`（权限 600）。
- 它没有模式，按自己的审批策略问。所有工具都报成 `other`，适配器按工具名归类。模型编号是一段 JSON。没有声明插话，运行中发送的消息由 Host 排队。
- 协议不收对话说明：写进 `acp/instructions/deepseek-<对话>.yml`，启动时 `--patch` 给它，设系统提示的 `personaSuffix`。那段文字按模板解析，`{{名字}}` 必须是它的变量，所以连着的两个左花括号拆开。
- 全局规则文件是 `$DSH_HOME/AGENTS.md`（默认 `~/.dsh`），之后它再读 `~/.agents/AGENTS.md`。
- 没有 `session/load`，历史直接读它的会话文件 `$DSH_HOME/sessions/<文件夹>/<编号>/session.v4.jsonl.zstd`（`deepseek-history.ts`）：每次写入是一个 zstd 帧，Node 自带的解压只解第一帧，所以先按帧切开；末尾不完整的帧不读。
- 日志版本不是 4、为空或解不开的会话在列表里跳过；有会话却一个都读不了时才报“会话格式变了”。摘要按文件的大小和修改时间记在内存里（300 个、每个 400 帧，第一次约 2 秒，之后约 40 毫秒）。

## 对话的文件夹读不了

打开会话前先读一次对话的文件夹（`core/folder-access.ts`，各家都经过这里），读不了就不启动 Agent，在对话里说明原因和去哪里允许。不先检查的话，各家的说法都看不懂（OpenCode 是 `uv_cwd`，Pi 只是“已退出”），Codex 和 Antigravity 会照常回答却读不到文件。

- 读对话自己的文件夹，不是外面的“文稿”：OrZen 自己新建的文件夹，“文稿”没有允许时也读得了。
- “文稿”“桌面”“下载”里的用单独的程序 `/bin/ls` 去读：没人回答系统的询问时，读会一直等，在主机进程里等会占住 Node 仅有的四个文件线程。
- 20 秒没回答，提示去主机的屏幕上点允许。拒绝过的，提示里写按 README 的命令重新启动主机；这样的人很少，不为它加按钮（用户 2026-12-13 定）。App 刚换掉、主机还没重新启动时读不了的，提示说明主机会自动重新启动。
- 提示里的名字和系统设置里的一致：App 自带的主机是“OrZen”，从源码目录装的是“OrZen Host”。

2026-12-13 在 macOS 26.6.2 的虚拟机里实测：在“文稿”里新建文件夹不需要权限；第一次读才询问，点允许马上生效；拒绝过、再改成允许的，整个 OrZen Host 重新启动后才生效，之前新启动的子进程也读不了。

## 模型的选择

OpenCode 和 DeepSeek 能接几百个模型，用户在设置的 Harness 页里挑给 OrZen 用的几个（`core/model-choice.ts`）：勾选、备注名、顺序和默认。一次保存由 Mac 写到装了这一家的各台主机。**两家程序的配置文件、登录和数据一概不改，启动它们时也不限制模型**（用户 2026-12-13 定）：在终端或别的软件里照常用全部模型，OrZen 只决定自己列出哪些。

- `agents.list` 的 `models` 是筛好、改好名、排好序的；其余放在 `hiddenModels`，只用来给正在用它们的对话、项目和默认值显示名字。
- 发给程序的永远是它自己的模型编号。没勾选的模型，正用着它的对话和导入的对话都不改。
- 没保存过选择时一切照旧，新对话不指定模型。保存过之后新对话写入生效的默认：用户设的（还勾选着）→ 程序自己的默认（还勾选着，从它新开的会话读）→ 勾选里的第一个。
- 保存过之后程序新增的模型默认不勾选；全部勾选时 `shown` 存 `null`，新增的直接显示。某台主机上一个勾选的都没有时列出全部，免得没有模型可用。
