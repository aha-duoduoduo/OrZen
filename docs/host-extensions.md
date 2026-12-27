# 内置扩展

管 Host 自带的每个扩展：做什么、有哪些方法、为什么这样做。改 `Host/src/extensions/` 里的某个扩展前先读它那一节，方法、规则或默认值变了就同时更新；有专题文档的，细节更新在专题文档里。扩展的写法见 [extensions.md](extensions.md)，Host 本身见 [host.md](host.md)。

只有一句话的几个：

- **login**：登录快到期时提醒，在 App 里重新登录，见 [主机自己的请求](host.md#主机自己的请求)。
- **tunnel**：主机旁边的隧道进程，见 [隧道](connection.md#隧道)。
- **idle-compaction**：对话空闲一段时间后压缩，见 [空闲时压缩](compaction.md#空闲时压缩)。
- **media**：告诉 Agent 怎样显示文件，一轮结束时把回答显示的文件和工具返回的媒体存成附件，见 [rich-media.md](rich-media.md)。
- **chats**：没有项目的聊天各有自己的文件夹，会话打开时告诉 Agent 怎样用它；聊天移到项目后，文件夹空了就删除，还有文件就放进项目的 `OrZen Chats/`。

## aside

旁问，像 Claude Code 的 `/btw`：在对话旁边问一句，不进主对话。追问直接向旁问对话 `message.send`。

`aside.ask({conversationId, text, context?, requestId?})`：

- 带上下文（默认）时，从对话最近结束且未回退的一轮分出，Agent 看得到之前的全部内容；`context: false` 或还没有结束的一轮时，在同一个文件夹新建空对话。
- 旁问是原对话的子对话（`origin` 为 `{kind: "extension", name: "aside", role: "aside"}`）：不出现在列表、搜索与通知里，随原对话一起删除。
- 问题和这一轮一记下就返回，App 马上显示；原生会话的分支和打开在这之后，起不来算这一轮失败。

权限（用户 2026-12-14 定，不要改回只读）：

- **完全沿用原对话，也可以改文件。** 原对话换了权限，旁问跟着换（记录里的 `followsPermission`）。旁问和原对话可能同时改同一个文件，不提醒也不限制。
- 用户把旁问在主区域打开、给它选过权限（在计划审批里选的也算）或换过 Agent 之后，它用自己的。
- 原对话换成了另一家 Agent 时，旁问用自己那家会逐项询问的模式（驱动的 `askingMode`）。
- 跟随的权限只在写对话记录的唯一入口（`Writer.putConversation`）里算，不由各处分别传。一轮开始时会话实际的权限和记录不同，就先换好再发消息。

## automation

**自动继续**

| | 什么时候 | 键 |
|---|---|---|
| 额度重置后 | 一轮因 `usage_limit` 失败、带着晚于失败时间的重置时间：重置后 30 秒发“继续刚才被中断的工作。” | `limit:<轮次>:<重置时间>` |
| 重启后 | 一轮被 Host 重启打断：10 秒后发同样的消息。连续最多继续 3 次，避免反复重启；有请求在重启时过期的、没有原生会话的不继续 | `restart:<轮次>` |
| 后台工作被重启打断 | 10 秒后告诉对话断了哪些；对话正忙就等，用户停止过就不发 | `background:<轮次>:<条目>` |

- 到期时再检查：对话还在、未归档、空闲，最后一轮仍是那一轮，开关仍打开；否则不发。
- 开关是扩展的设置 `resumeOnLimit`、`resumeOnRestart`，默认打开。等待中的任务随对话推送，客户端用 `task.cancel` 取消。
- 对话设了额度规则时，先按规则换模型或重置，见 [额度规则](limits.md#额度规则on-limitts)。

**Agent 自己的定时**（只由 Agent 设，只管调用方自己的对话）

- `schedule_add({text, times? | everyMinutes?, start?, days?, until?})`、`schedule_list`、`schedule_cancel({id})`。`times` 是每天的时刻（主机的本地时间），`everyMinutes` 从 1 分钟到 7 天，`days` 是星期几（1 周一到 7 周日），`until` 是到哪天为止。时间的计算在 `calendar.ts`。
- 主机关着时错过的时刻，回来后只补发一次，再从下一个时间点接着；上一次发的还排在队列里时，这一次跳过。
- 两次之间对话是空闲的，列表里不显示在后台继续。

**稍后继续**：`schedule_followup({minutes, text})`，1 分钟到 24 小时后提醒自己，用来检查构建、部署等。

- 任务带 `followUp: true`，设下它的那一轮记为 `continues: "follow_up"`。一轮被停止时，这个对话约的提醒一起取消。
- 到期时对话还在运行或在等回答，就每 15 秒再看一次，空闲后把已到期的合并成一条发出。否则一轮长工作里约下的几次提醒，会在结束后一条条变成新的一轮，排在用户的消息前面。

定时消息和提醒开始的一轮安静结束（`quiet`）：不推送，原来已读的保持已读；结果该用户看时 Agent 用 `notify_user`；权限请求、提问、失败照常通知。被重启或额度打断后的继续也一样。

**`nothing_new`**：没有新内容时 Agent 调用它并结束，不写一段说明。定时的一轮记下 `nothingNew: true`；别的对话发来消息的一轮里，表示不用送回回答（见 [relay](#relay)）；用户自己的一轮、子对话的一轮报错。App 怎样收起见 [relayed-messages.md](relayed-messages.md)。

另有方法 `automation.schedule({conversationId | create, text, at?, everyMinutes?, times?, until?, label?})`，供客户端定时发消息，`create` 时第一次新建对话。

## files

这台主机上的文件。只能访问个人目录和起点 `ORZEN_DEFAULT_CWD`（群晖的 `/volume1` 在个人目录之外），按真实路径判断，符号链接指向外面的也拒绝。

| 方法 | 作用 |
|---|---|
| `files.folders({path?})` | 文件夹，标出项目，供选择工作目录 |
| `files.list({conversationId, path?})` | 工作目录里的文件与文件夹，不含隐藏文件与符号链接 |
| `files.read({conversationId, path, offset?})` | 分块读取，每块最多 1 MiB，`nextOffset` 为 `null` 时读完。`path` 相对工作目录或聊天的 `outputs/`，也可以是绝对路径 |
| `files.write({conversationId, path, data, baseSha256?})` | 整体替换已存在的文件，不超过 4 MiB；给了 `baseSha256` 而文件已变时返回 `conflict` |
| `files.keep({conversationId, path})` | 复制成对话的附件，供播放器按地址读取；同一内容只存一份，单个不超过 200 MB |
| `files.search({conversationId \| cwd, query, limit?})` | 输入框里 `@` 之后的查找，最相符的在前。git 仓库按 `git ls-files`，其他文件夹跳过隐藏、依赖与构建文件夹，最多五万项；列表保留 10 秒 |
| `files.icon({cwd, name?})` | 可能是项目标志的图，最多 3 个，用户选定的 `.orzen/icon.svg` 永远排第一。结果保留 10 分钟，挑选规则在 `icons.ts` |

**项目图标**：工具 `set_project_icon({path})`，由自带的 Skill `project-icon` 调用（在对话里用 `/` 命令或直接说）。

1. 检查 SVG：约为正方形的 `viewBox`、有形状、不超过 200 KB，没有文字、图片、渐变、裁剪、蒙版、滤镜、`<use>`、样式表（App 的读取器画不出这些）。
2. 推送 `checkIcon`，由 App 用画侧边栏的同一段代码试画，用 `files.iconChecked` 回答，取最先的。画不出就不设置，把原因交给 Agent：例如带满幅底板的图标，图形离边缘太近会被当成边框去掉，只剩实心方块。10 秒内没有 App 回答就照常设置，并说明没有检查。
3. 放到 `.orzen/icon.svg`，App 画出的标志存为 `.orzen/icon-mark.png`，推送 `iconChanged`，各设备立即换上。候选稿放在 `.orzen/icon-drafts/`。

## ucu

把 UCU（独立的 Mac 后台操作工具）里等用户处理的事显示到对话里。两边互不依赖：扩展运行 `ucu requests --env ORZEN_CONVERSATION_ID`，找不到程序就保持空闲、约每分钟再找一次，不报错也不提示；不给 Agent 注册工具，不写进说明，删掉 `extensions/ucu` 其余部分不受影响。

- **哪些主机接**：只有正式主机（Mac 的默认数据目录、Windows 的 WSL 里的默认目录）。测试用的 Host 不接：2026-11-29 一台留下的测试 Host 收到过真实的系统框。
- **放在哪里**：`origin.env` 里有这台 Host 的对话编号，就用授权卡片放进那个对话（可带截图）。认不出对话的（例如在终端里跑的 Agent）作为[主机自己的请求](host.md#主机自己的请求)，UCU 自己的确认框也一样：用户可能不在电脑前（用户 2026-12-17 定）。按规则自动填入密码（`request.auto`）认不出对话时只发一条通知。
- **状态**：什么还开着由 UCU 决定，扩展不保存。重新运行时按 `snapshot` 核对；别处答了（`request.closed`）就撤回卡片，`request.updated` 用新卡片替换。
- **叫醒**：`callWaiting` 为 false 时，发起的调用已经返回，扩展给那个对话发一条消息说明结果。到期的、用户停止的那一轮不叫醒。
- **密码**：按钮带 `password` 时 App 要密码，经 Host 交给 UCU，不记进对话，也不写日志。局域网和隧道都加密（见 [connection.md](connection.md#局域网加密)）。
- **日志**：回答主机自己的请求时记 `machine.answered`：哪台设备、哪个按钮、带没带密码。
- **始终允许**是 UCU 的按钮，之后 UCU 自动填入并发 `request.auto`，扩展写进对话并通知。

对话编号怎样到各家 Agent 的命令和 MCP 服务，见 [agents.md](agents.md)。测试用的假程序是 `Host/test/fake-ucu.mjs`：在数据目录的 `extensions/ucu.ts` 里用它的路径调用 `ucu({ command })`，就替换内置的，不会碰到真实的 UCU。

## webhooks

把事件签名后发到推送服务，地址来自身份设置的 `ORZEN_PUSH_HOST`。

**发给谁**：只发给告诉过推送密钥的设备。设备连上时调用 `webhooks.follow {key, seal, language}`（`key` 是推送密钥、`seal` 是它给这台主机专用的加密密钥，都是 64 位十六进制；只有凭设备证书换来令牌的设备能调用），存在扩展状态 `phones` 里；设备被撤销时删掉它的两把密钥，并马上发一个不带它的事件；主机自己被移除时，全部设备的都删掉。没有这样的设备时什么都不发，也不注册。第一次要发时向 `POST /v1/hosts` 注册，拿到编号和签名用的 secret，存在扩展状态 `registration` 里，地址改了就重新注册。

**什么时候发**：一轮结束、出现待回答的请求、扩展的通知、需要更新实时状态时（`live`，最多 8 项）；等你处理的对话数变了而没有事件说过时，等 2 秒发 `attention`。

**内容**：POST 到 `<地址>/v1/events` 的 JSON，样例在 `Host/protocol/fixtures/`。

- **能看懂的内容只在 `sealed` 里**（用户 2026-12-27 决定）：对话标题、项目名和路径、主机名、回答、命令和请求内容、用了哪些 Agent，都按设备加密，收事件的一方和苹果都看不到。没给过 `seal` 的设备（旧版 App）没有密文，通知只有通用文字，不退回明文。
- `sealed`：按推送密钥分，各有 `notice`（通知的标题、副标题、正文）和 `live`（和 `live` 数组逐项对应）。
- 事件编号、类型、时间；主机的编号；`devices`（要通知的设备的推送密钥）。
- 对话：编号、上层对话 `parentId`、`continues`、通知设置 `notifications`；项目只有认不出名字的编号（`path`，按本机随机数算出），聊天为 `null`。
- `attention`：这台主机等你处理或未读的对话数。`closed`：上一个事件之后结束的请求编号。
- 轮次：编号、状态、是否安静 `quiet`（被重启打断、会自己继续的也算）、有没有 `notify_user` 写的话 `alert`。额度用完的正文要写是否排上了自动继续，要等各扩展都听到这一轮结束，所以晚一拍发。
- 请求：编号、种类、是不是子对话转来的 `from`、权限请求能怎么答 `decisions`（`allow`、`allowForSession`、`deny`）。

**加密**（`sealed.ts`，设备那边在 `OrZenKit/Sources/OrZenKit/PushSeal.swift`，两边共用样例 `Host/protocol/fixtures/push-seal.json`）：

- AES-256-GCM，写成 `1`（格式版本）加上 base64 的“12 字节随机数、密文、16 字节校验”。每台主机的密钥由设备从自己的总密钥算出：HKDF-SHA256，`info` 为 `orzen-push-seal/1/<主机编号>`。
- 附加认证数据用换行连接：`orzen-push-seal/1`，然后通知是 `notice`、主机、对话、事件类型、请求的编号；实时活动是 `live`、主机、项目、请求的编号、请求所在的对话、种类、可选回答（逗号连接），没有的留空。所以甲请求的文字配不到乙请求的按钮上。
- 队列里存的是原文（在本机数据库里），发出时才用当时的密钥加密；重试也用新的密钥。
- **按字节截短：** 苹果一条推送最多 4096 字节。通知的原文最多 2000 字节，实时活动每项 330 字节，按最坏情形（20 个已结束的请求；四项都是能回答的请求）留出其余部分。截在完整的字上：半个字符在设备上解析不了。
- 实时活动没变的项沿用上次的密文：随机数每次不同，重新加密会被当成有变化，再推一次。

**签名**：请求头 `X-OrZen-Host` 是注册得到的编号，`X-OrZen-Timestamp` 是秒级时间戳，`X-OrZen-Signature` 是 `sha256=` 加上以 secret 对“时间戳.请求体”计算的 HMAC-SHA256。

**重试**：网络错误与 5xx 按 5 秒、30 秒、2 分钟、10 分钟、1 小时重试，Host 重启也不丢；4xx 不重试。重试带 `retry: true`，更新未读数，已经答过的请求不再发。

## handoff

对话换 Agent，或原生会话没有看过之前的内容时，把缺少的部分交给它。来回切换时每个原生会话只补自己没看过的（`seenPosition`）。同一个 Agent 接着做、只换模型时不需要交接。

- **写入历史**：支持的 Agent（能力 `history`：Claude Code、Codex、Pi、DeepSeek、OpenCode）在会话打开时写进原生会话。
- **文字交接**：Antigravity、写入失败、设置里关掉（`replay`）、借给别的主机的会话，把内容整理成一段放在消息前面。
- 两种共用一个上限。没交接进去的较早内容，Agent 用 `conversation_history({before?, limit?, full?})` 往前读。

**上限**：不超过距离压缩阈值剩余空间的一半，也不超过 `replayTokens`（默认 200,000），至少 4,000。这样写入本身不会引发压缩，还留出同样多的空间工作。

**写什么**（`replay.ts`）

- 从最新的往前，用户消息、回答、工具调用与结果按原样写，单个输出不超过 `replayOutput`（默认 20,000 字符，保留头尾）。
- 放不下时七成留给原样写入，其余给摘要和文字：旧内容用其中最后一次压缩的摘要代替（空间不够 500 Token 就不用），压缩之后到写入范围之前的写成一段文字。
- 开头与每换一个 Agent 有一条说明：这些是记录不是请求，调用是谁做的，修改文件前重新读取。
- 隐藏思考不跨 Agent。常见的凭据（`Bearer`、`sk-`、GitHub 令牌）换成 `[redacted]`，文字交接也一样。
- **给了却没被读到的消息**（`unread`，目前只有 Claude Code 会说明）夹在看过的内容中间，单独记。缺的只有它们时不写进历史（“只是记录”会被当成不用管），整条随下一条消息用文字带上；`/compact` 单独发，留给它后面那条。

内核只负责转交：钩子返回 `history: {entries, through}`，适配器写好后发 `historyWritten`，`seenPosition` 才推进；没写成就由文字交接接手。

**各家怎样写**

| Agent | 做法 |
|---|---|
| Codex | 官方的 `thread/inject_items`，会话打开之后写 |
| Claude Code | 追加到会话记录，接在主线最后一条带编号的条目之后（可能是系统条目）；接在更早的条目后面会成为被忽略的分支 |
| Pi | 追加到会话文件，补一条 `model_change` 留在原来的模型上 |
| DeepSeek | 在 `session.v4.jsonl.zstd` 后面追加一帧（`acp/deepseek-replay.ts`） |
| OpenCode | `session export` 加上历史，再 `session import` 成一个新会话（`acp/opencode-replay.ts`） |
| Antigravity | 写不进去（1.6.1）：官方接口没有导入，存储是不公开格式的数据库 |

- Claude Code、Pi、DeepSeek、OpenCode 的进程只在启动时读，所以写在启动进程之前。Claude Code、DeepSeek 的记录格式不是公开承诺的接口，写入失败就退回文字。
- **DeepSeek**（0.3.0-rc.4 实测）只在这些条件都满足时才写，写到一半失败就截回原来的长度：
  - 拿到它自己的写锁（对 `session.lock` 的非阻塞 `flock`，由 perl 持有，Node 做不到）；它运行期间一直持有这把锁。
  - 存储是它默认的压缩格式和目录（`dsh --dump-config`）。
  - 记录完整：最后一帧写完、没有空行、序号连续、没有未结束的轮次、步骤或压缩。
  - 第一条模型看的消息是系统提示词，排在别的后面它会拒绝读这份记录；新会话先放一条占位的，它下一轮换成自己的。
- **OpenCode** 不能往已有会话里导入。旧会话不删也不改（删除会连带子会话、正在跑的回答和撤销位置）；新会话的编号与顺序都核对过、进程用它启动成功后才改用。
- **回退**：Claude Code 与 Codex 分到保留的最后一轮；Pi 把紧接在被丢弃一轮之前的写入一起去掉（条目带 `orzenHistory`），剩下的再写一次。

**上下文上限与压缩阈值**（`driver.contextLimit`）从各家自己的设置读，读不到按 10 万估算：

- **Pi**：模型的 `contextWindow`（没写时 128,000）减 `reserveTokens`；`compaction.modelOverrides` 优先，项目设置优先于用户的，`compaction.enabled` 为假时没有阈值。写入的条目用量记为 0，Pi 会跳过它们改用估算，判断压缩不受影响。
- **Codex**：`config/read` 的 `model_context_window`、`model_auto_compact_token_limit`；没设时用 `models_cache.json`，窗口按 `effective_context_window_percent` 折算（`gpt-6.1-sol` 50 万 × 95%，与运行中的线程报告的一致），阈值按窗口的 90% 估算。
- **Claude Code**：用不发消息的进程问 `getContextUsage`。
- **ACP 的三家**：每轮在 `usage_update` 里报窗口，按模型记下，以窗口当阈值；跑过一轮之前读不到。2026-12-21：DeepSeek 100 万，OpenCode 免费模型 20 万，Antigravity 1,048,576。

**压缩摘要**（`driver.compactionSummary`，存着复用）：之后有已回退轮次的不用。

- Claude Code 取记录里 `isCompactSummary` 的正文，去掉它给自己的“不用询问就继续”和记录路径；Pi 取 `compaction` 条目的 `summary`。
- Codex 的压缩结果是加密的，用不保存的临时分叉让模型写一份。
- Antigravity 不通知压缩（能力 `silentCompaction`）：旧的部分放不下时，用 `session/fork` 分到内部目录，拒绝全部工具、不带 MCP，让它复述一遍，原会话不变。复述只用这一轮交接剩余的时间，超时或失败就记下跳过，改用截短的文字；用过子代理的会话不能分支，也用文字。

**文字交接的写法**

- 包括用户与其他 Agent 的消息、回答、命令与输出摘要、改动的文件、读取与搜索、子代理、待办、失败，各带上是谁做的。从最新的往前取，第一条放不下的保留头尾截短（不够 500 字才省略），更早的写明省略了几条。
- 用户消息的附件（最新的至多 6 个）随这一轮的消息一起给它。
- 一轮的提示有字节上限的（能力 `promptBytes`）：Antigravity 1.6.1 超过约 20 万字节就从末尾截掉，用户的消息没了，它什么也不答。所以消息完整放进去，记录按剩下的字节取；最后组装时（`acp/session.ts` 的 `fitted`）按实际字节再核对，超出就从最长的一段中间截短；消息和附件本身就超过时，这一轮报错。
- 对话里记一条 `x.handoff.context`。

**验证**：`Host/scripts/replay-e2e.ts`（Claude Code、Codex、Pi：首次接手、切回、压缩后切换、回退、带签名思考、图片、约 7 万 Token 的历史）和 `acp-replay-e2e.ts`（其余三家）。用真实 Agent 与现造的对话，问题里不能含答案。

## delegate

让 Agent 把任务交给这台主机上任意的 Agent 与模型。工具、设置、怎样算做完、App 的方法见 [subagents.md](subagents.md)。

## moves

对话移到别的项目，在这台主机上或另一台主机上：Agent 的 `move_to_project`、App 的 `moves.transfer`。条件、步骤和失败时的处理见 [cross-machine-conversations.md](cross-machine-conversations.md#移到另一个项目)。聊天文件夹里指向文件的链接，按那个文件过去。

## relay

对话之间协作，各 Harness 上体验相同：一个对话的 Agent 给其他对话发消息（任何项目、任何 Agent、任何一台主机），按名字找到对方。一个项目里的对话就是它的团队：各有角色，一个协调，共用任务板，一次一个对话发版。对方不是子对话，留在自己项目的列表里，用户可以照常打开和继续。

消息在 App 里怎样显示见 [relayed-messages.md](relayed-messages.md)，跨主机怎样送达与补发见 [cross-machine-conversations.md](cross-machine-conversations.md#跨主机发消息)。

**给每个对话的说明**：最上层对话的会话打开时都收到同一段（自己的编号、项目、角色和协作规则），原文在代码里。其中用户定的：

- 和主线无关的事先找负责的对话发过去，没有就用卡片建议新开。
- 新对话沿用当前对话的 Agent、模型与权限模式；换了 Agent 就用那边的默认。思考强度按工作选，没指明时是中档，不看设置里的默认强度（那只管用户自己新开的对话）。接手角色的沿用原来的强度。
- 做完任务先验证、合并回主线、关掉工作树，再标完成。

### 找对话与发消息

`project_conversations({query?, agents?})`

- 调用方的项目列全部未归档的对话，三天没用过的只给名字和编号；其他项目只给名字、主机、协调是谁、对话数和正在运行的数。两台主机同名时，主机和项目都带上主机编号。没列出的照样能按名字或编号发消息。
- 刻意短：列表进了上下文，每次调用都要重读。2026-12-13 一次返回过约 7.4 万字，本项目只占 1.2 万。所以可用的 Agent 与模型也只在 `agents: true` 时给。
- `query` 匹配项目、路径、对话的名字与旧名字、角色与职责。

`conversation_send({text, to?, project?, machine?, title?, role?, agent?, model?, effort?, notice?, compact?, files?})`

- `to` 是名字、旧名字或编号。先找调用方的项目，再找其他项目，未归档的优先；重名时列出候选让它给编号。不能指向子对话和自己。
- 给 `project` 就在那里新开（文件夹不存在就建，不能是聊天目录）；只给 `title` 时开一个不属于项目的普通对话，不能带 `role`。
- 立即返回。对方正在运行时消息直接进入这一轮，Agent 不支持插话时才排在后面。
- `notice` 只是告知，对方的回答不送回。`compact` 见下面“协调”。

`conversation_reply({text, to?, files?})`：在这一轮中途先回答发送方。这之后又做了事的，一轮结束时发送方再收到最后回答，否则不重复送。不要只为了说“收到”调用它。

**回答怎样送回**

- 对方这一轮结束后，还没回答过的发送方各收到一次最后的回答。被用户停止的一轮不发；Host 重启切断的，等接着做的那一轮结束再发；失败的一轮照样告诉对方；还有工作留在后台的，真正做完后再回答一次。
- 发回的回答与通知不再触发回答，所以两边不会自己一直说下去；每对对话的消息数有上限（`maxMessages`，默认 100）。
- 等回话时发送方显示为在后台继续（`continues: reply`，“已发给”条目带 `awaiting`）。
- **没有要回的**用 `nothing_new`：每次回答都叫醒对方、让它把整个上下文重读一遍（2026-12 一周 694 条自动送回的回答里，187 条不到 120 字）。由收到消息的 Agent 自己判断，程序不按长短或内容猜；问题、任务、要结果的必须回答。
  - 只算它最后读到的那一条，同一轮里更早的消息照常回答。
  - 调用之后才插进来的、调用时还没读到的也照常回答。Claude Code 会说读到了哪条，别家按之后有没有工具调用结束来算，说不准时送回答（2026-12-13 用 Pi 实测，两种都丢过回答）。

**附带文件**（`files`）

- 发送方主机上的路径，每个最多 1 GB，读不到就报错、什么都不发。工具说明要求脚本、存档用附件，不写进文字：曾有对话把两万多字的脚本编码进消息，光写就要几分钟。
- 文字文件在 4 KB 以内、同一条消息合计不超过 16 KB 的，照附件交给 Agent；更大的只写明名字、大小、位置和开头三行（`core/sent-files.ts`）。因为 Claude Code 会把提到的文件全文放进上下文，2026-12-12 一次 20 份测试输出约 11 万字节。用户自己添加的附件不受影响。

发送方是谁和该怎么做，作为上下文放在消息前面，不显示。扩展记下每个对话用过的名字（只算人和模型起的，最多 10 个），所以改名后旧名字仍能找到。

### 角色与协调

- 角色记在对话上（`ext.relay` 的 `role`、`duty`、`coordinator`），**角色就是对话的名字**：`team_set_role({role, duty?, conversation?, coordinator?})` 设置或清除，对话随即改名；用户之后改了名字，角色跟着变。`duty` 是一句它负责什么。
- 一个项目只有一个协调，排在列表第一个。它的名字默认是“项目名 协调”，设置 `coordinatorName` 可以改成只用项目名。
- **发给另一个项目的，交给那个项目的协调**，它知道原本要给谁，发送方的结果里写着转给了谁。同一个项目里照常发给指定的对话。
- **改成员的设置**：`team_set_agent({conversation, agent?, model?, effort?})` 只有协调能用。正在跑的一轮不打断，下一轮生效；换了模型或 Harness 时写明那个对话的上下文现在多大、新模型要整段重读，由协调自己权衡，不自动压缩（用户定的：压缩有成本，也可能丢失细节）。
- **派新问题前先压缩**：协调给本项目的角色发消息或任务时可以带 `compact`（要保留什么，或 yes），先排一轮压缩，消息排在后面。
- **接班**：`role_handover({summary, agent?, model?, effort?})` 由持有角色的对话调用，开一个新对话接手角色、协调身份、未完成的任务、工作树和发布状态，旧对话这一轮结束后归档。还在等的回答改发给接手的（状态 `heir`），不会把旧对话从归档里恢复；用户自己恢复了旧对话时照旧发给它。归档会终止旧对话的后台工作，接手的对话收不到结果，所以还有后台工作、或结果还没送到时拒绝移交：等到结果，或终止不需要的再移交；带 `end_background` 时随旧对话一起结束。长对话每收到一次消息都要重读很多内容，协调按列表里的上下文用量请它接班。
- **建议新开**：`conversation_propose({title, text, role?, agent?, model?, effort?})` 放一张卡，用户点“开始”才开。只有项目对话能用。
- **整理成团队**：`project_overview({project?})` 给出每个对话的近况和文档该写在哪里；步骤写在工具说明里，要用户确认后才设角色、归档。内容会交给做整理的 Agent 的模型，所以只在用户要求时用。
- **归档**：`conversation_archive({conversation, archived?, machine?})` 按名字、旧名字或编号归档，`archived: false` 取回；用户同意才用，不能归档自己，正在运行的拒绝。也能归档别的主机上的，见 [cross-machine-conversations.md](cross-machine-conversations.md#归档别的主机上的对话)。`conversation_delete({conversation})` 只删本机的，删了找不回来，所以只认编号，或和标题一字不差的名字，而且没有别的对话现在或以前叫这个名字（空格、大小写不同也算，归档的、别的项目的都算）；其他情况什么都不删，把可能的几个和编号列给 Agent，同名的全部列出。

### 任务板、发版与工作树

- **任务板**按项目：`team_tasks({id?, done?})`、`team_task_add({title, details?, for?, release?})`、`team_task_update({id, status?, note?, for?, release?})`，状态是 open、claimed、done、blocked。列表只给没做完的，说明和备注各给开头 200 字。
- `for` 是角色或对话，任务作为消息发给它。done 或 blocked 时告诉派任务的对话（用户派的发 App 通知），同一版（`release`）全部完成时告诉协调。
- **一件事只叫醒对方一次**：这些话和成员写给用户的话先留着（`held.ts`），这一轮结束时接在回答后面，对方没有在等回答就合成一条通知。用户停止的一轮不发回答，留着的话照发；发送失败的下一轮结束或主机启动时再发。“这一版都完成了”送出前再看一次看板。
- **发版**：`release_begin({note?})`、`release_end`。期间同项目的其他对话每轮开始时得知，不合并到主线、不部署；另一个对话在发版时失败，并记下这个对话，那次发版结束时马上发消息叫醒它（`waiting`）；没有被拒绝过的不打扰。对话被归档或删除时自动解除，同样叫醒。协调发版不先问用户，发完给汇总。
- **工作树**：`worktree_open` 在 `.orzen/worktrees/` 开工作树与分支；`worktree_close({discard?})` 在分支已合并、没有未提交的改动时删除。不放弃时不强制删除，交给 git 自己拒绝；读不了状态时报错，不当成干净。协调发版前按列表里“是否已合并”核对。

### 只提醒和用户有关的

- **别的对话发起的一轮安静结束**：不推送，原来已读的保持已读。用户插过话、调用了 `notify_user`、出错（Host 重启打断的除外）的不安静。对话自己开始的一轮和子对话发回结果开始的一轮跟着上一轮：用户交代的事做完时照常通知。
- 判断在内核（`transitions/turns.ts` 的 `told`）。`noticedAt` 是最后一件该用户看的事的时间，安静的一轮结束时，原来已读到它的就把 `readAt` 推到最新，两端 App 不用另写规则。
- **`notify_user({message})`**：有给用户看的时调用，最多 8000 字，记在轮次的 `alert` 上，通知正文就是它，算未读。用户在这一轮只看得到这段话，所以要决定的事、数据和原因都要写进去。用旧参数 `reason` 调用会报错：模型会照前文的旧写法只写一句，默默收下的话用户只看到这一句。用户发起的一轮里调用什么也不改。
- **有协调的项目里，成员的话由协调读**（用户定的）：成员收到别的对话的消息，这一轮连失败也安静（`answersSender`），失败原因作为回话发回；成员的 `notify_user` 转给协调，由它决定告诉用户什么。用户自己在成员对话里发起的一轮照常通知。

### App 的方法与限制

- `relay.team {cwd}`、`relay.setRole`、`relay.addTask`、`relay.updateTask`；变化时推送 `teamChanged {cwd}`。
- 已知限制：排队的消息被用户从队列里取走时，发送方那一行不更新，也不发回回答；建议卡在 Host 重启后点“开始”不再有效。

## memory

同一项目里各 Agent 共用一份项目记忆，就是 Claude Code 自己的 auto memory。适配器说出自己的记忆文件夹（`AgentDriver.memoryFolder`，目前只有 Claude Code）；其他 Agent 会话打开时收到文件夹位置、索引 `MEMORY.md`（最多 200 行、2.5 万字）和与 Claude 相同的写法。本机的 Claude Code 自己会读，什么都不加。

**记忆跟着项目所在的主机走，一个项目只有一份**，不管这台装没装 Claude Code：

- 没装时位置照样按它的规则算，用到时才建；之后装上就直接看到，卸载时 Host 不删。
- 借用另一台主机的 Claude Code 时，那边关掉它的 auto memory（`autoMemoryEnabled: false`），改为和其他 Agent 一样，用这台主机的文件工具读写这台主机上的记忆（`AgentDriver.readsMemory` 为否）。以后这台装上 Claude Code，用的是同一个文件夹，不分叉。
- 旧版借用时留在那台主机上的记忆，第一次连上时合进来：没有的照写，同名不同内容的另存为 `名字-2.md`，合完删掉那边的文件。

## harness-config

这台主机上各 Harness 自己的用户级 MCP 服务与 Skill（设置的“MCP 与 Skill”页）。写进 Harness 自己的配置，所以在终端里运行也生效；新会话读到，已打开的不变。App 连着每台主机，从一处读、向另一处写，所以同一台的 Harness 之间和不同主机之间是同一种操作。

各家怎样读写在适配器里（`AgentDriver.nativeConfig`，`agents/*/config.ts`），没有这个字段的不出现。每台主机另有一项“借用的 Harness”（`borrowed`，`contracts/borrowed-config.ts`），管理它借用别的主机的 Agent 时用的本机 MCP 与 Skill。

| Harness | MCP | Skill 文件夹 |
|---|---|---|
| Claude Code | 读 `.claude.json`；写用 `claude mcp add-json` / `remove --scope user`（它运行时不断重写这个文件，自己改会冲突） | `skills/`；插件的在 `plugins/installed_plugins.json` |
| Codex | App Server 的 `config/read`（只取用户层）与 `config/value/write`（注释和其余内容不动） | `skills/`，共用 `~/.agents/skills`；插件的从 `skills/list` 认出 |
| Pi | `mcp.json`（权限 600） | `skills/`，共用的同上 |
| Antigravity | 读 `~/.gemini/config/mcp_config.json`；写用 `agy mcp add` / `remove`（`add` 整条替换并启用，原来停用的再 `disable`）；不支持 SSE | `~/.gemini/config/skills/`，共用的同上（1.5.19 在家目录之外运行也读） |
| OpenCode | 全局配置的 `mcp`，有 `opencode.jsonc` 用它，否则 `opencode.json`；超时是毫秒 | `skills/`，共用的同上（1.19.3 也读 `~/.claude/skills`，那是 Claude Code 的，不列） |
| DeepSeek | 补丁文件里 `@deepseek-ai/dsh-mcp-client` 的条目：`profiles/acp/cordis.patch.yml` 和家目录的 `cordis.patch.yml`；不支持 SSE，服务名最多 32 个字符 | `$DSH_HOME/skills/`，共用的同上（`DSH_AGENTS_HOME` 可改） |
| 借用的 Harness | 数据目录的 `borrowed-mcp.json`（权限 600，损坏时拒绝覆盖）；不支持 SSE，名字不能是 `machine`、`orzen` | 数据目录的 `borrowed-skills/`，不共用 |

- **OpenCode**：1.4.11 以前的版本不认识 `cwd`，写了整个程序就打不开，所以不带这一项并告诉用户；它自己的 `opencode mcp add` 是问答式的，用不了；文件里有注释时只读不写。
- **DeepSeek**：新加的写进家目录那份，不碰接入配置那份（那里有它的服务地址）；已有的在原文件里改，写入前核对 MCP 以外的内容没变；删到没有条目时写 `[]`，空文件会让它起不来。

| 方法 | 作用 |
|---|---|
| `harness-config.list()` | `{agents, items}`。`origin` 是 `own`、`shared` 或 `plugin`；`broken` 是目标已不存在的链接；`hash` 跨 Harness、跨主机可比，不含密钥 |
| `harness-config.read({kind, agent, name, cursor?})` | MCP 是共有字段的形式；Skill 一页最多 4 MB，`next` 传回 `cursor` 取下一页 |
| `harness-config.write({kind, agent, name, value})` | Skill 的 `value` 是 `{upload, chunks, done}`，写在临时文件夹，`done` 时才换进去 |
| `harness-config.remove({kind, agent, name})` | |
| `harness-config.cloneSkill({agent, url, path?})` | 从 Git 仓库安装，可以用 GitHub 的 `/tree/` 地址；有多个 Skill 又没写路径时列出名字 |

工具 `borrowed_mcp({action, …})` 让 Agent 查看、登记或移除“借用的 Harness”里的 MCP。`list` 不返回参数与密钥；`set` 和 `remove` 在非完全放开的权限下弹出确认卡。

约定：

- **比较与复制 MCP**：只看命令、参数、环境变量、工作目录、地址、请求头。超时各家默认不同，只有来源设了才写；只有一家才有的字段（Pi 的 `exposure`、Codex 的 `env_vars`）留在目标原来的条目里。家目录写成 `~` 传输。不检查目标主机上有没有这个命令。
- **共用文件夹**：Skill 总是写进这个 Harness 自己的文件夹，让选择只影响它一个。一个 Harness 离开 `~/.agents/skills` 里的 Skill 时，还在读它的 Harness 各得到一份真实文件夹，然后删除共用的那份。
- **内容不同**时 App 不自动选，列出各版本由用户选。插件带来的只能复制出去，不能移除。
- **Host 自带的 Skill**（`Host/skills/`，现在只有 `project-icon`）：装进每个 Harness 和“借用的 Harness”（`bundled.ts`）。
  - 别人的 Skill 不放进来，由自带的 Skill 在用到时从原仓库装（如 `logo-design`）。
  - 只有内容仍和 Host 上次装的一样才更新；用户改过或换过的、本来就有同名的不动。
  - 用户删了的不再装回；用户原样装回来，又继续跟着更新。
- **UCU 的 MCP**：只有正式主机、又找得到 UCU 时，给还没有 `ucu` 的 Harness 加上。已有的不动，用户删了的不再加回。
  - Mac 找 `~/.local/bin/ucu` 或 `UCU.app` 里的；WSL 只查当前 Windows 用户的位置，不扫描其他账户，写入前试运行 `version`，结果缓存以免反复拉起 Windows 程序。
  - Pi、OpenCode、DeepSeek 和“借用的 Harness”给 660 秒超时，避免切断等用户处理的一步。
- **什么时候装**：每次启动，之后每分钟看一次 Harness 和 UCU 有没有变，失败的也在这时重试；Mac 首次启动装好 UCU 后调用 `harness-config.bundle()` 马上装。启动后的 `list` 等第一遍做完再列。

验证：`Host/scripts/harness-config-e2e.ts` 用真实的 `claude`、`codex`、`pi` 在临时目录检查写入后程序自己读得到。

## usage

用量账（`ledger.ts`）和从它汇总的用量页。给 Agent 的 `team_usage` 见 [limits.md](limits.md#给-agent-的工具)。

- **记账**：每一轮结束时，把每个模型的用量加到结束时所在的 UTC 小时上，按来源、Agent、模型、发送者分开；一个 UTC 日一个状态键，只重写当天。约 4,600 轮的账约 69 KB，汇总约 2 毫秒。
- 删除对话不动账。分叉复制来的轮次（`copiedFrom`）和导入的（`imported`）不入账：在原来的地方算过，或不是在这里运行的。
- 账里记下模型当时的名字。用量页先按现在的列表找名字，找不到才用记下的，再没有就显示编号。
- 模型换了编号时（Pi 的提供方改名），账随内核的 `modelsRenamed` 一起改。

| 方法 | 作用 |
|---|---|
| `usage.summary({timeZone?, period?})` | 总计、峰值日、连续天数，按天、模型、Agent、设备的明细。`period` 是 `today`、`week`（今天和前 6 天）或 `all` |
| `usage.conversations({timeZone?, period?, model, limit?})` | 用了这个模型的对话，按用量排，默认 20、最多 50 |
| `usage.day({timeZone?, date})` | 某一天完成过轮次的顶层对话；导入的历史没有对话记录 |

## pi-config

这台主机上 Pi 的模型提供方（`models.json`，含密钥）与扩展（`extensions/`），按条目读写（Mac 设置的“Pi”页）。目录由适配器给出（`AgentDriver.directory`）。写入后重新探测，`agents.list` 随之更新；已打开的对话要重新打开。MCP 在 [harness-config](#harness-config)，按模型的提示词在 [prompts.md](prompts.md)。

| 方法 | 作用 |
|---|---|
| `pi-config.list()` | `kind` 是 `provider` 或 `extension`；`hash` 只用来比较两台主机，不含密钥。Host 自己装的 `orzen-model-prompts.ts` 不列 |
| `pi-config.read`、`write`、`remove({kind, name, …})` | 只动这一项，文件里别的内容不变；配置文件权限 600；扩展不超过 8 MB |
| `pi-config.models({name})` | 一个提供方的模型，不含密钥 |
| `pi-config.offered({name, id?})` | 提供方的服务列出的模型，每个附上做好的配置 `entry` |
| `pi-config.setModels({name, models, added?, changes?})` | `models` 是新顺序，没列的删掉。`changes` 改名称、上下文、最大输出、思考、图片；给 null 就删掉，交给 Pi 的默认 |
| `pi-config.setDefault({model})` | 写进 Pi 的 `settings.json`，和在 Pi 终端里选模型写的是同一处 |
| `pi-config.renameProvider({name, to})` | 改提供方的名字 |

- **顺序**就是 `models.json` 里的先后，App 的模型菜单照这个排。
- **`offered` 的配置**取自 Pi 的公开模型目录 `https://pi.dev/api/models`（缓存 4 小时，连不上时只写 `id`）。
  - 上下文、最大输出、思考、图片优先取做模型的那家，没有才取转售方的。
  - 思考级别与 `compat` 只在做模型的那家、并且协议相同时才取：转售方的接法（如 Qwen 套餐的 `thinkingFormat: qwen`）不能照搬。
  - 同一提供方已有模型单独走另一种协议时（如网关上的 Claude 走 `anthropic-messages`），同类新模型照它写。
  - 不写价格，网关的价格各不相同。
- **改名**时，凡是写作 `提供方/模型` 的地方一起改：Pi 的设置、提示词模板、这台 Host 上用这些模型的对话，否则 Pi 启动时找不到模型、直接退出。已打开的会话照用旧名，下次打开才用新名。不能和 Pi 自带的提供方同名。设备记着的旧模型名，App 不再发给 Host（`AgentInfo.listed`）。
- App 保存时写到与来源主机内容相同的每台主机，内容不同的不动。

## agent-updates

这台主机上各 Agent 程序的版本与更新。怎样更新由各适配器说（`agents/<名字>/program.ts`），与它运行时用同一套查找位置；扩展只管状态、版本比较与回退。

- `agent-updates.status()`：每家的 `version`（空表示没有）、`latest`、`checked`（查不到最新版本不算错误，只是不提供更新）、`runnable`（这台主机的 Node 能否运行最新版）、`installable`、`state`。最新版本 30 分钟内不重查。
- `agent-updates.install({agent, version?})`：立即返回，进度看 `status`。

| Agent | 查最新版本 | 更新 |
|---|---|---|
| Pi | npm | Host 所用 Node 旁边的 npm 全局安装；新版本启动不了时退回原版本 |
| Codex | npm 的 `@openai/codex` | `codex update` |
| Claude Code | `downloads.claude.ai/claude-code-releases/latest` | `claude update`。借用别的主机的时，这里仍显示本机的 |
| Antigravity | 官方安装脚本的发布清单 | `agy update`；查版本时带 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，避免它自己更新 |
| OpenCode | npm 的 `opencode-ai` 或 `@opencode/cli`，看装的主版本 | `opencode upgrade <版本>` |
| DeepSeek | npm 的 `@deepseek-ai/dsh` | npm 全局安装 |

- **只有 Pi 能在没有它的主机上新装**，其他装完还要登录，由用户自己在终端里装。Host 的 PATH 找不到 `pi` 时，在 `/usr/local/bin`、`/opt/homebrew/bin`、`~/.local/bin` 中第一个能写的地方放一个脚本。
- 更新后 Host 丢掉探测结果。Codex 所有会话共用一个 App Server，等没有会话时才换新版本；其他每个会话一个进程，下次打开就是新的。

## prompts

各 Agent 的提示词分层管理，各主机一致。各层、送法、生效时机、同步、方法和按模型的模板都在 [prompts.md](prompts.md)。

## limits

各家账户的额度、重置、Agent 的查询工具和额度规则，见 [limits.md](limits.md)。

## checkpoints

每一轮开始与结束时给工作目录拍快照，用来看改动、还原文件，并告诉 Agent 同一个目录里还有谁在改。方法 `checkpoints.diff`、`restore`、`startOver`、`sweep`；拍法、大文件、清理和还原的规则见 [branching.md](branching.md#文件快照)，保留多久见 [存储与清理](host.md#存储与清理)。

## machine

`machine.info()`：Host 所在主机的类型、型号与系统，App 按它画图标，第一次被问时读一次。

- macOS 读 `system_profiler SPHardwareDataType` 的型号名称，因为硬件编号（如 `Mac15,13`）看不出是哪一类。
- 群晖由 DSM 才有的 `/etc.defaults/VERSION` 认出，型号读 `/proc/sys/kernel/syno_hw_version` 或 `synoinfo.conf` 的 `upnpmodelname`。
- 其他 Linux 读 `/etc/os-release` 与 DMI 的产品名（VPS 上是 KVM）。

## keep-awake

只在 macOS 加载。有一轮在运行，或 30 分钟内（`lookaheadMinutes`）有到期的任务时，用 `caffeinate -i -w <Host 进程>` 阻止空闲睡眠；Host 退出时它也结束。合上盖子且用电池时系统仍会睡眠。

## titles

用模型给对话起标题：用户新建的对话开始第一轮时，在后台把第一条消息交给模型，要求 8 个词或 20 个汉字以内。有人改过的标题不会被替换；生成失败时保留从第一条消息截取的标题。

**用哪个模型**：设置 `generators` 按对话所在的 Harness 指定。没有指定时**只用对话所在的那一家**，因为第一条消息会交给起标题的模型（用户 2026-12-04 定）：

- 自己会起标题的（`AgentCapabilities.titles`）用它起的；第一轮结束还没收到，再按下一条起。

  | Agent | 怎样得到 |
  |---|---|
  | Claude Code | 用它自己的小模型起，写进会话记录的 `ai-title` 行（2.1.318） |
  | Antigravity | 服务端起，经 `session_info_update` 发来，不一定是消息的语言（1.5.19） |
  | OpenCode | 用它配置里的标题模型起，协议不发，从 `session/list` 读（1.19.3） |

- 其他的（Codex、Pi、DeepSeek）用这一家标了 `light` 的模型，没有就用默认模型。`light` 按名字里的档位标：haiku、luna、flash、mini、nano，取版本号最新的（`agents/light.ts`）。Codex 的终端会自己起标题，但应用服务端不起（0.172.0）。
- 这一家不可用（没装、没登录）时不起标题，不换别家。

`titles.regenerate({conversationId})`：根据第一条与最近的消息重新起，用户改过的标题也会被替换；失败时报错、标题不变。

**单次生成**（`AgentDriver.generate`，扩展里是 `host.generate`）：不带工具，不加载设置与钩子，不保存会话。

- ACP Agent 在 Host 自己的文件夹里开一个会话，工具请求一律拒绝，用完关掉；Antigravity、DeepSeek 没有删除的办法，留在那个文件夹里。
- **Agent 的报错不能当成回答**：Claude Code 没登录、额度用完时以“成功”结束，要看 `is_error`（2.1.318）；Antigravity 把额度用完说成回答（“⚠ Individual quota reached…”）。没登录的报错曾被写成标题，所以 Host 启动时会把这样的标题改回第一条消息截取的。

验证：`Host/scripts/titles-e2e.ts` 用本机真实的 Agent 各起一次、再重新生成一次（`E2E_AGY_MODEL` 给 Antigravity 换一个还有额度的模型）。

## commands

用户用过的斜杠命令。用户发来的以 `/名字` 开头、后面是空格或结尾的消息，记下这个 Agent 的这条命令的时间；Agent 或扩展发的、`/Users/…` 这样的路径不算。`commands.recent({agent})` 返回 `{used: {名字: 毫秒}}`，命令列表据此把最近用过的排在前面。

## preferences

App 共用的设置，每台主机各存一份：默认 Agent、各 Agent 的默认模型、思考强度与权限模式、输入框里的 Harness（`composerHarnesses`，最多 4 个）、项目改的名字（`projectNames`）等。Host 只保存，不解释内容，App 新增设置项不需要改 Host。写入后推送 `preferences.changed`，其他设备马上更新。

- `preferences.get`；`preferences.set({values})` 合并写入，`null` 删除，总大小不超过 64 KB。
- `preferences.change({path, value | add | remove})` 只改一项，例如 `["agents", "codex", "effort"]`。App 用它：整张表写回会让两台设备互相覆盖。
- 用量圈的顺序与开关在 `limitsDisplay`：额度按账号跨主机显示，所以 App 写进每台连着的 Host，读的时候取 `at` 最新的一份。

[批量整理对话与项目](conversation-organization.md)也通过这个扩展保存方案和项目显示名。

## library

`library.searchPage({query, limit?, cursor?, cwd?})`：搜消息正文，从新到旧，`cursor` 取下一页，读到最早时为 `null`。

按表的行号一段段读，每段 2,000 行，段与段之间让 Host 处理别的消息；凑够 `limit` 条或找了 1.5 秒就返回。两万个对话的库上一段约 10 毫秒、最长约 70 毫秒，常见词第一页约 0.06 秒，读完整张表约 6–8 秒。

工具 `search_conversations({query, limit?, from_user?})` 让 Agent 按标题与消息搜索以前的对话，返回片段。

`from_user: true` 只在用户自己写的话里找（`library/typed.ts`），给审查查证“用户同意过”用：Agent 会在文档里编造用户的决定，所以宁可少给，不能把 Agent 写的当成用户说的。

- **算用户写的**：App 发来的消息；用户在任务板上建的任务的标题和说明。归档的对话也找，不看标题。
- **不算的**：Agent、别的对话、定时消息和自动继续发来的；Agent 建、用户转派的任务；消息里引用的段落（以 `>` 开头的行，多半是 Agent 的原话）；从别处导入的会话（没有 App 的记录，可能是 Agent 启动的）。
- **返回** `{found, more, timeZone}`：从新到旧，每条消息一项，有对话的名字与编号、`at`（`timeZone` 的当地时间）、片段；这一轮后来被回退的带 `reverted`。一直找到最早的一条才返回，所以没找到就是没有；`more` 为真表示到了 `limit`（默认 20，最多 100），后面可能还有。一百万条记录的库上找完约 1 秒。
- **认不出的**：用户粘贴的 Agent 的话，Agent 操作 App 发出的消息。用户在提问卡上的选择不是消息，不在里面。

## import（可选）

在 Host 之外开的 Claude Code、Codex、Pi、Antigravity 等会话不会自动出现，用户在“导入旧会话”里挑选。

| 方法 | 作用 |
|---|---|
| `import.candidates {agent, cwd?, query?, limit?, archived?, all?}` | 这台主机上的原生会话，从新到旧，默认 50、最多 200；`all` 时不截断。带是否已导入、文件夹是否还在（`folderExists`）、能否补回附件（`repairable`） |
| `import.run {agent, nativeIds, directories?, archived?}` | 逐个导入，一次最多 50 个，一个失败不影响其他 |
| `import.all {agents}`、`import.progress` | 首次启动的“全部导入”，含归档的 |
| `import.selected {agent, id, nativeIds, directories?, repairs?, archived?}`、`import.selectedProgress {id?}` | 导入窗口的手动导入；`repairs` 是只补回附件的已导入会话 |
| `import.counts {agents}` | 还没导入的个数 |

- **后台导入**：`import.all` 和 `import.selected` 立即返回进度，App 关掉不影响，Host 重启后接着做，已导入的跳过。各自同一时间只有一批。
- **列不出会话的 Agent 记进 `unlisted`**，首次启动显示“读取失败”，不当成没有历史。来源重复返回同一页时也这样记，不把读到一半的列表当成全部。
- **接着做**：对话指向原来的原生会话，之后发消息就在上面继续，也能回退和分支。原文件保持不动；按原生会话编号识别，不会重复导入。
- **文件夹**：`directories` 给原来的文件夹已不在的会话指定新路径。Claude Code 与 Pi 按目录保存会话，改了目录后能否接着原会话还没有用真实 Agent 验证。

**从哪里读**

- Claude Code：SDK 的 `listSessions` 列出，内容由适配器自己读会话记录，从最后一条顺着父条目往回，遇到压缩点从压缩前接着读。SDK 的 `getSessionMessages` 只从最后一次压缩读起，压缩过的长会话只剩最后几轮。
- Codex：`thread/list`（留出子代理与临时线程）与 `thread/read`；只有它有归档。
- Pi：会话目录里每个文件当前分支上的消息。
- ACP：加载会话时回放的历史。按消息编号区分相邻的两条用户消息；原来的工作目录不在时读取失败，要选新文件夹。Antigravity 读额度用的会话不列出。

**归到哪里**

- 聊天：其他 App 的聊天与数据目录（设置 `chatRoots`）、Host 的聊天根目录，以及直接在家目录、桌面、文稿、下载本身开的会话（`chatFolders`，里面的文件夹不受影响）。
- 其余为项目。在 git 工作树里开的归到所属仓库；工作树已删掉时按 `.claude/worktrees/`、`.orzen/worktrees/` 的位置认。

**导入成什么样**

- 经过与实时相同的映射：Claude 工作时用户发的消息成为那一轮里的插话，后台任务的通知不算用户的消息。
- 用户消息里的图片、声音和嵌入的文件存为附件；只有链接的写成“附件：名字（地址）”，不去读取链接。工具结果里以 base64 带回的不保存，与实时一样。
- 没有逐轮时间的，开始和完成时间留空，不显示导入当天。
- 导入时就是已读，活动时间取原会话的。轮次带 `imported`，没有用量；对话带 `imported: {agent, nativeId, at, …}`。
