# Host

Host 在每台主机上运行编程 Agent，并保存对话。客户端只连接 Host，不直接对接任何 Agent 的协议。推送通知由独立的推送服务发出，Host 经 webhooks 扩展把事件交给它。

## 设计原则

调用模型、执行工具、管理上下文、压缩、加载 Skill、判断权限，这些由各家 Harness 自己完成，Host 不重复。Host 只做 Harness 之间、设备之间的事：

- **翻译**：适配器把各家协议转换成统一的记录。
- **记录**：保存一份不属于任何 Harness 的对话记录，所有设备、所有 Agent 以它为准。
- **连接**：客户端走 WebSocket 调用方法，Agent 走 MCP 调用扩展注册的工具，两者背后是同一组对话操作。

在这三件事之下，内核再提供一个让它们可靠的基础：任务（到时间执行、失败重试、重启后继续）。内核之外的功能都是扩展。参考了 Pi 的做法：核心小，功能放在外面；所有内容都是带种类的记录；客户端看到的进度都已保存；外部动作不放在数据库事务里。

规则（`test/architecture.test.ts` 检查第一、二、五、六条）：

1. **依赖单向**：`server` → `core` → `store` → `contracts`；`agents/` 和 `extensions/` 只依赖 `contracts/`，扩展之间不互相引用，只共用 `extensions/shared/`（它也只依赖 `contracts/`）。
2. **职责唯一**：只有 `store/` 编写 SQL（例外只有只读别家程序自己的数据库，列在架构测试里并写明理由）；只有 `core/transitions/` 修改对话、轮次、条目的状态。
3. **新功能的位置**：新的条目种类、任务种类、方法、MCP 工具、能力声明，或扩展自己的 `state`。需要改内核的表结构时，先重新审视设计。
4. **进内核的门槛**：一项能力至少有两个扩展需要，才放进内核。
5. **扩展相互独立**：只通过方法和记录交流；关掉任何一个扩展，内核和其他扩展照常运行。
6. **单个文件的长度**：每个文件 700 行以内（目标 500 行），超过说明它承担了不止一件事，按职责拆分；确实要保持完整的文件写进 `LONG_FILES` 并写明原因，最多 1,500 行。内核、适配器和扩展的总量不设上限：内核随功能增长是正常的，判断它是否变厚看职责里有没有混进某个 Agent、某个扩展或产品策略。

## 运行

- 运行环境：Node.js 22.18 以上。Node 直接运行 TypeScript（去掉类型注解），数据库用 Node 自带的 `node:sqlite`。依赖只有 Claude Agent SDK、ACP SDK 与 `ws`；安装时排除可选依赖，不装 SDK 自带的 Claude Code，Host 运行用户自己的 `claude`。
- 启动：`bin/orzen-host`。macOS 上 `scripts/install-launch-agent.sh` 从仓库暂存一个版本到 `~/Library/Application Support/<Host 文件夹>/runtime/versions/<版本>/`，安装 LaunchAgent `<Host 标识>`（身份设置的 `ORZEN_HOST_ID`），由它运行 `OrZen Host.app`，App 再用 node 运行启动器 `launcher/launcher.ts`，启动器再运行 Host；**安装会停止正在运行的 Host**。VPS 的 `scripts/install-systemd.sh` 相同。LaunchAgent 的进程类型（`ProcessType`）是交互（`Interactive`）：Host 启动的 Agent 是用户正在等待的工作，优先级与在终端里运行时相同；设为后台（`Background`）时，主机繁忙时 Claude Code 启动需要 40 多秒（终端里 3 秒）。
- 系统权限：macOS 把一个进程控制其他 App、读取文稿等受保护的文件夹、录制屏幕等请求记在 launchd 启动的那个进程名下，它下面的所有进程（启动器、Host、各个 Agent 和它们运行的命令）都算它的。所以 LaunchAgent 运行的是 `OrZen Host.app`（`Host/macos/`，安装脚本用 `build-app.sh` 构建到 `~/Library/Application Support/OrZen Host/`），它一直作为 node 的父进程，转发 launchd 的信号：系统框写“OrZen Host”，允许的权限只属于它，换 node 版本、升级 Agent 都不会丢。它用 Apple Development 证书签名，重新构建后权限仍然有效；每一项权限的说明都是“OrZen 里的智能体发起了这个请求。”。Mac App 自带的那份放在 App 里面，系统把它的权限记在外层 App 名下，框里和设置里写的都是“OrZen”；App 在磁盘上被换掉后它要整个重新启动（[host-in-app.md](host-in-app.md#app-换掉以后)）。若 launchd 直接运行 node，系统框会写“node”，权限给的是 node 程序本身。系统不记录是哪个对话发起的。
- 更新：在使用中调用 `host.update`。Host 从 `ORZEN_UPDATE_SOURCE`（安装脚本设为仓库的 `Host/`）暂存一个新版本，请启动器切换：启动器停止旧 Host，试运行新版本，新版本准备好之后才确认，试运行退出或超时就回到旧版本（表结构变化时连同数据库）。结果在 `hello.update` 里。目录布局、状态文件、消息与手动回滚见 [host-updates.md](host-updates.md)。启动器本身的更新要重新运行安装脚本。重启后被打断的工作由任务和扩展接着处理。
- 数据目录：`host.sqlite`（全部记录）、`attachments/`（上传的附件）、`traces/`（打开原始记录时）。

| 环境变量 | 作用 | 默认 |
|---|---|---|
| `ORZEN_BIND_ADDRESS` | 监听地址；非本机地址必须设置令牌 | `127.0.0.1`（启动脚本为 `0.0.0.0`） |
| `ORZEN_PORT` | 端口 | 身份设置（`Config/identity.xcconfig`）的 `ORZEN_HOST_PORT` |
| `ORZEN_TOKEN` / `ORZEN_TOKEN_FILE` | 主令牌：安装 Host 时生成，用于第一次加入和安装、管理这台主机，也可以直接连接（Mac App 用它连本机的 Host）；客户端用设备证书换来自己的令牌（`POST /v2/session`）。`bin/orzen-host` 在两者都没有时，macOS 上读钥匙串 `<Host 标识>` | 无 |
| `ORZEN_ROUTES` | 这台主机告诉客户端和其他主机的地址（`machines.state` 里的路线），逗号分隔，按尝试顺序，例如 `ws://mac.<tailnet>.ts.net:8765,ws://192.168.1.20:8765`；不设置时用主机名与本机网卡地址 | 无 |
| `ORZEN_DATA_DIR` | 数据目录 | macOS `~/Library/Application Support/<Host 文件夹>`（身份设置的 `ORZEN_HOST_FOLDER`），Linux `~/.local/share/orzen-host` |
| `ORZEN_CHAT_ROOT` | 无项目聊天的文件夹根目录 | macOS `~/Documents/OrZen Chats`，Linux 数据目录下 `chats` |
| `ORZEN_DEFAULT_CWD` | 浏览文件夹的起点 | 个人目录 |
| `ORZEN_HOST_NAME` | 显示的主机名；你在 App 里改过名字后用改过的（存在数据库里） | 系统主机名 |
| `ORZEN_CLAUDE_PATH` | `claude` 的位置 | 常见位置与 `PATH` |
| `ORZEN_CODEX_PATH` | `codex` 的位置（Codex CLI，需支持 `app-server`） | `~/.local/bin/codex`、Homebrew、`/usr/local/bin` 与 `PATH` |
| `ORZEN_PI_PATH` | `pi` 的位置 | Homebrew、`/usr/local/bin` 与 `PATH` |
| `ORZEN_ACP_AGENTS` / `ORZEN_ACP_AGENTS_FILE` | ACP Agent 列表（JSON 数组），见下文 | 无 |
| `ORZEN_DISABLED_EXTENSIONS` | 启动时停用的扩展，逗号分隔，用于没有 App 的主机；其余扩展的开关在 App 里设置，见 [extensions.md](extensions.md) | 无 |
| `ORZEN_TRACE` | 为 `1` 时把各 Agent 的原始收发写入数据目录的 `traces/` | 关闭 |
| `ORZEN_PARENT_PID` | 父进程退出时 Host 一起退出 | 无 |
| `ORZEN_UPDATE_SOURCE` | `host.update` 暂存新版本用的 Host 源码目录；安装脚本设为仓库的 `Host/`。不设置时不能在使用中更新 | 无 |
| `ORZEN_LAUNCHER_STATE`、`ORZEN_LAUNCHER_PROTOCOL` | 启动器运行 Host 时设置：状态文件的路径与启动器协议版本。不要手动设置 | 无 |

测试：`npm test`、`npm run typecheck`。测试覆盖内核、任务、扩展接口与 MCP、协议、每个扩展、四个适配器（Pi 用按 RPC 文档写的替身进程 `test/fake-pi.ts`）、真实录制样例的回放（`test/recorded.test.ts`）、与客户端共享的协议样例（`test/protocol-fixtures.test.ts`）、启动器（`test/launcher.test.ts`，用按协议写的假 Host 进程）与 Host 的闸门（`test/updates.test.ts`），以及架构规则。

端到端脚本在临时端口与临时目录上运行，不影响正在运行的 Host，运行时加 `node --disable-warning=ExperimentalWarning`：

- `scripts/claude-e2e.ts`、`scripts/codex-e2e.ts`、`scripts/acp-e2e.ts`：真实 Claude Code（Haiku，每次几美分）、Codex CLI（可用 `ORZEN_CODEX_PATH` 指定）与 ACP Agent（`ACP_COMMAND`、`ACP_ARGS`、`ACP_ENV`、`ACP_MODEL`），检查权限、插话、停止、重启后续接、按模型的用量与原生编号，并让 Agent 通过 Host 的 MCP 服务调用一个扩展工具；Claude 另外检查提问、子代理运行时插话（子代理转到后台继续、之后送回结果）、思考带文字，以及运行中 Host 重启后由 automation 自动继续。
- `scripts/limits-e2e.ts`：真实 Claude Code（Haiku）与 Codex 各说一句，额度随回复更新、没有多查一次，借用的主机同样收到，`team_usage` 给出这两个对话（[额度](limits.md)）。
- `scripts/pi-e2e.ts`：真实 Pi（`E2E_MODEL` 选模型），检查 ask 模式的确认、提问工具、`/reload`（会话开始后写的 AGENTS.md 生效，之后 Host 的 MCP 工具照常可用）、MCP 工具、插话、停止、重启后续接与用量。
- `scripts/background-e2e.ts`：真实 Pi 与 Claude Code，现造的脚本：长脚本转后台并在结束时唤醒，毫秒写的 `timeout` 不卡住模型，卡住的脚本由模型查看后结束，Pi 与 Claude Code 派 Pi 子代理拿到最终答案，父代理查看、结束并让子代理继续，关闭后没有残留进程。
- `scripts/replay-e2e.ts`：真实 Claude、Codex 与 Pi，现造的对话：历史写进原生会话后接着用工具，切回只补缺少的部分，压缩后切换（Codex 的加密摘要转成文字），回退到切换之前。
- `scripts/orchestration-e2e.ts`：真实 Claude、Codex 与 Pi，检查中途换 Agent 的上下文交接、Codex 委派 Claude 子代理（包括子代理的权限请求在 Codex 的对话里确认）、Claude 委派 Pi 上的模型、Claude 开一个带角色的 Codex 对话并收到它的回答。
- `scripts/aside-e2e.ts`：旁问，真实 Antigravity、Claude Code、Codex 与 Pi（`E2E_AGENTS` 选）：问题在半秒内显示、用 Agent 的原生分支、主对话运行时问也只带已经结束的内容、沿用并跟着主对话的权限；打印各段用时。
- `scripts/branching-e2e.ts`：真实 Claude、Codex、Pi 与 Antigravity 各自记两个暗号，回退掉第二个后只记得第一个，编辑后重来、从第一轮分出新对话也各自正确，并确认用的是 Agent 的原生分支；Claude 另外写文件后连同文件回退。
- `scripts/features-e2e.ts`：三个 Agent 的单次生成与模型起的标题、按工作目录的命令、`/compact` 后仍记得内容（Pi 会话太短时 Pi 不压缩并说明）、删除对话后导入原生会话并接着做、运行时 `caffeinate` 阻止睡眠、Pi 网关余额、Host 重启后 Pi 新旧回答各自保留。
- `scripts/continues-e2e.ts`：真实 Claude Code（Haiku）在后台命令运行时结束的一轮，以及用 CronCreate 给自己约了两分钟后唤醒的一轮，都记为 `continues: "background"`，从这时到它自己开始一轮之间一直是“空闲、后台在运行”，没有空档；那一轮结束时为 `null`。
- `scripts/steer-e2e.ts`：真实 Claude Code（Haiku），在读文件、短命令、长命令、子代理、几个操作排队、给别的对话发消息、等用户回答、外接工具一直不结束时各加入一条消息，看操作有没有做完、消息等了多久、Claude 有没有照做（约 3 分钟；`ONLY=` 选几项）。
- `scripts/waiting-e2e.ts`：别的对话派来的活有命令留在后台时，中间用户另问一句、重启主机、续接后马上停止，发起方都只收到一次最后的结果（真实 Claude Code，约 4 分钟）。
- `scripts/record-fixtures.ts`：各 Agent 真实跑一轮，录成 `test/fixtures/` 下的样例；Agent 协议变化时重新录制。
- `scripts/teamwork-e2e.ts`：真实的 Claude Code（Haiku）、Codex、Pi、Antigravity（可以只写几家）各收到 20 份现造的测试输出和一个任务：找出其中一份中间的词、认领任务并读完整说明、查出模型编号后按它新开对话、把任务标成完成，协调只收到一条消息；再收到一句纯告知和一个问题，问题必须回答，纯告知有没有送回会打印出来；打印任务板和查看对话各返回多少字。改这些工具返回的内容时运行，每家约一分钟。
- `scripts/restart-e2e.ts`：真实的 Claude Code、Codex、Pi、Antigravity（可以只写几家）各运行一条长命令，另有一台主机借用这里的 Claude Code，这时更新主机、再强制结束主机，检查每个对话始终只有一个进程、之后自动接着做，并打印关闭用了多久。
- `scripts/borrowed-restart-e2e.ts`：另一台主机的几个对话借用这里的 Claude Code，在运行中、等授权、刚点停止、后台子代理工作时重启这台主机，关闭途中再发一条带图的消息、送回一条回答，检查每个对话都和自己的主机重启时一样。约 1 分钟，几美分。
- `scripts/update-e2e.ts`：不需要 Agent。暂存当前工作树、运行启动器，经协议调用 `host.update` 更新到当前工作树并确认，再更新到一个加了表、在准备好之前出错的副本，确认回滚并且数据库恢复。

## 代码结构

| 路径 | 职责 |
|---|---|
| `src/contracts/` | 记录、条目种类、适配器接口、扩展接口的类型，带代码的错误类 `HostError`，以及适配器与扩展共用的代码：按行收发 JSON 的子进程（`line-process.ts`）、远程通道等 |
| `src/store/` | 表结构、读写；唯一编写 SQL 的地方 |
| `src/core/transitions/` | 状态转换：创建对话、排队、开始与结束一轮、记录条目、打开与了结请求、重启恢复 |
| `src/core/runner.ts` | 一个对话的 Agent 会话：打开与续接、把 Agent 事件交给状态转换、流式文字、空闲关闭 |
| `src/core/branching.ts` | 回退、分支与导入（`ConversationBranches`），为每个 Agent 做原生分支 |
| `src/core/requests.ts` | 向用户的请求与回答的去向：交给提问的 Agent 或扩展，没有等待的提问按消息回答（`ConversationRequests`） |
| `src/core/service.ts` | 对话操作：发送、插话、排队、停止、修改设置、回退；回答请求、分支与导入交给上面两个文件 |
| `src/core/sent-files.ts` | 一条消息交给 Agent 时的样子（扩展加的内容、附件）；别的对话发来的文字文件：短的照附件交给 Agent，长的只给名字、位置和开头 |
| `src/core/cut-turns.ts` | 被重启打断的轮次：有没有别的一轮接着做，没有就通知等它的一方 |
| `src/core/sessions.ts` | 删除对话与把对话移到别的文件夹，各 Agent 的原生会话跟着删除或移动；对话移到别的主机时的导出与按原编号写入（转换在 `transitions/transfer.ts`） |
| `src/core/agent-options.ts` | 适配器声明的选项：保存、检查、交给适配器 |
| `src/core/tasks.ts` | 任务执行器 |
| `src/core/extensions.ts` | 扩展的加载、停用与替换（每项注册都能撤下），按目录同步增删与重新加载，注册的方法、MCP 工具和钩子，设置 |
| `src/core/host-api.ts` | 扩展在 `setup` 里拿到的接口（`HostApi`）：读取、发送、注册方法、工具、任务、钩子与路线，推送、通知与提问 |
| `src/core/loader.ts` | 从目录找出扩展模块（带内容指纹），按代数导入 |
| `src/core/extension-modules.ts` | 扩展的重新导入：模块地址带代数、同目录文件跟着重新加载，其他版本的扩展用正在运行的内核 |
| `src/server/` | HTTP（健康检查、附件、MCP 入口）、WebSocket 连接、协议方法、对外格式；`version.ts` 是 Host 的版本与构建它的提交（暂存脚本也用） |
| `src/server/machines/` | 主机之间的连接（[cross-machine-conversations.md](cross-machine-conversations.md)）：`identity.ts` 主机密钥、共用密钥的公钥、证书、撤销、已知的主机与路线；`network.ts` 在 `/v2/machines` 上双向认证、每对主机一条连接、断线补发、重启识别、按名字空间分发、HTTP 票据；`routes.ts` 拨号（Tailcat 路线经隧道程序转发）与握手 |
| `src/workspace/` | 附件存储 |
| `src/agents/` | 适配器：`claude/`、`codex/`、`acp/`、`pi/`，`remote/`（借用另一台主机的 Claude Code，以及选用哪台主机的）；共用的工具分类（`tools.ts`）、程序的查找与更新（`program.ts`）、超时（`process.ts`）、只按 LF 分行的 JSONL 读取（`jsonl.ts`）、登录环境 |
| `src/extensions/` | 内置扩展：`aside/`、`automation/`、`chats/`、`checkpoints/`、`commands/`、`delegate/`、`files/`、`handoff/`、`harness-config/`、`idle-compaction/`、`import/`、`keep-awake/`、`library/`、`limits/`、`machine/`、`media/`、`moves/`、`pi-config/`、`preferences/`、`memory/`、`relay/`、`titles/`、`tunnel/`、`usage/`、`webhooks/` |
| `src/app.ts`、`src/main.ts`、`src/config.ts`、`src/traces.ts` | 组装、进程入口、环境变量、原始记录 |
| `launcher/launcher.ts`、`scripts/stage-runtime.ts` | 启动器（试运行、确认、回滚）与暂存版本的脚本，只用 Node 自带的库（暂存脚本另用同样只靠 Node 的 `src/server/version.ts` 读提交），见 [host-updates.md](host-updates.md) |
| `macos/` | `OrZen Host.app`：LaunchAgent 运行的程序（`main.c`）与构建脚本，让系统权限记在 OrZen Host 名下 |
| `protocol/fixtures/` | 客户端收到的消息样例，Host 与 Swift 客户端的测试共用 |

## 数据模型

每张表只有身份、归属、排序和查询用到的字段是固定列；`data` 列保存完整记录的 JSON，固定列是从记录里复制出来的。以后需要按新字段查询，加一个表达式索引即可，不动数据。SQL 里不写取值限制（`CHECK`），取值由代码校验。编号是带时间顺序的 UUIDv7。

| 表 | 固定列 | 记录 |
|---|---|---|
| `conversations` | `parent_id`、`activity_at`、`archived_at` | 对话：标题与来源（截取、模型生成、用户设置）、类型（`project` / `chat`）、工作目录、所属项目 `project`（工作目录在某个 git 仓库的 worktree 里时是那个仓库的主文件夹，侧栏把它列在这个项目下；不在 worktree 里时没有）、当前 Agent 与模型、思考强度、快速模式（`fast`，没有即标准速度）、权限模式、状态、预览、来源、上下文用量、已读到的活动时间 `readAt`、删除标记 `deletedAt`、分支来源 `forkedFrom`、导入来源 `imported`（Agent、原生编号、时间）、扩展数据 `ext` |
| `threads` | `conversation_id`、`agent`、`native_id` | 原生会话：某个 Agent 侧的会话编号。一个对话可以有多个，分属不同 Agent。还记录这个会话看到的最后一个条目位置、从哪个会话的哪一轮分支而来（`branchedFrom`），以及适配器自己的少量状态。`nativeId` 为 `null` 的记录表示下一次新开会话（这一列存空字符串） |
| `turns` | `conversation_id`、`thread_id`、`position`、`status` | 一轮：输入、发送者（用户与设备、另一个对话的 Agent、扩展；Agent 自己开始的一轮发送者是本对话）、执行的 Agent 与模型、失败、按模型拆分的用量、耗时、原生位置、回退标记 `reverted`、从原生会话导入的轮次带 `imported` |
| `items` | `conversation_id`、`turn_id`、`parent_id`、`position`、`native_id`、`kind`、`status`、`deleted` | 时间线上的一切：消息、工具、请求、提示、扩展条目 |
| `tasks` | `kind`、`conversation_id`、`status`、`due_at`、`key`（唯一） | 必须完成或定时执行的事 |
| `state` | `scope`、`owner`、`key` | 扩展按命名空间保存的数据 |
| `sections` | `conversation_id`、`start` | 对话怎样切成段、每段的概况（[长对话：按段存取](app-architecture.md#长对话按段存取)）。只是索引，从轮次和条目算出：没有、规则的版本不同或读不出时重新建，丢了不丢内容 |
| `receipts`、`attachments`、`meta` | | 命令回执（去重，保留 24 小时）、附件、Host 编号与序号 |

每次写入在一个事务里完成，事务内改动的行带同一个新序号 `seq`；提交后这些行作为一组变化推送。客户端记住最后的序号，重连时只取更大的部分。条目的删除只做标记（`deleted`）；删除对话时，它的轮次、条目、原生会话、任务与扩展数据都删除，对话记录只留下带 `deletedAt` 的标记，增量同步也能传达删除。

扩展的数据存在 `state` 表，按扩展名和所属对象区分，扩展不建自己的表，也不写 SQL；需要按条件查询记录时，由 store 提供通用的查询（如 library 用的文字搜索）。

记录格式的演进：只加可选字段，读取时缺少的字段按默认值处理；必须改变已有字段的含义时，给这种记录加版本号 `v`，在 store 读取处用一个纯函数把旧版本转成新版本，不批量迁移数据。

### 条目种类

| 种类 | 内容 |
|---|---|
| `user` | 文字、附件、发送者 |
| `assistant` | 回答文字；`phase` 为 `commentary`（过程说明）或 `final` |
| `reasoning` | 思考摘要 |
| `plan` | 提出的计划（Markdown） |
| `todo` | 待办列表：每项文字与状态 |
| `command` | 命令、工作目录、输出、退出码 |
| `file_change` | 改动的文件：路径与类型（`write` 整个写入、`add` 新增、`update` 修改、`delete` 删除、`move` 移动），Codex 附带 diff |
| `search` | 读取与查找文件：路径或匹配条件、输出 |
| `web` | 联网搜索与网页读取：关键词或地址、输出 |
| `subagent` | Agent 自带的子代理：说明、提示、模型、结果；它的条目挂在下面；在后台继续时带 `background: true` |
| `tool` | 其他工具（含 MCP）：工具名、输入、输出 |
| `request` | 等待回答的请求：权限（`permission`）、提问（`question`）、计划确认（`plan`） |
| `compaction` | 上下文压缩 |
| `notice` | 提示 |
| `error` | 失败：类别、说明、额度重置时间 |
| `x.<扩展名>.<种类>` | 扩展自己的条目，如 `x.handoff.context`（交接了哪些内容）、`x.delegate.task`（委派的任务与结果）、`x.relay.sent`（发给其他对话的消息） |

工具类条目都保留原始工具名 `tool` 与输入 `input`，认不出的工具归入 `tool`。客户端遇到不认识的种类按通用样式显示。条目状态：`running`、`completed`、`failed`、`interrupted`；请求为 `pending`、`answered`、`cancelled`、`expired`（Host 重启后无法再回答）。

权限请求带 `action`（`command`、`file_change`、`file_read`、`tool`），回答统一为允许一次（`allow`）、本会话允许（`allowForSession`）、拒绝（`deny`）。提问带 `asMessage` 时，Agent 并不在等这个回答：回答由 Host 作为用户的下一条消息发出；这种提问不随这一轮结束而取消，Host 重启也保留，用户直接发来的下一条消息也算回答了它；在卡片下面的输入框里写的回复（`deny` 带 `message`）同样记为对第一个问题的回答，不算拒绝。拒绝可以带 `message`，告诉 Agent 改做什么（权限、计划、提问都可以，像在终端里打字回复）；批准计划可以带 `permissionMode`，之后按这个模式继续（Claude Code 收到 `setMode`）。

### 为以后保留的数据

有些数据现在还没有功能使用，但只能在发生时记下，错过就补不回来。它们都在记录的 JSON 里，不占固定列：

| 数据 | 位置 | 以后可能的用途 |
|---|---|---|
| 按模型拆分的用量（输入、输出、缓存读写、思考、费用、请求次数） | 轮次 `usage` | 用量统计页面、费用 |
| 执行的 Agent、版本、模型、思考强度、权限模式、Host 版本 | 轮次 | 统计、对比模型、排查某个版本的问题 |
| 原生轮次位置（Claude：这一轮最后一条记录的编号；Codex：轮次编号；Pi：这一轮第一条用户消息的记录编号） | 轮次 `nativeTurnId` | 回退、从某一轮分支（见 [branching.md](branching.md)） |
| 首个输出时间、耗时、结束时的上下文用量 | 轮次 | 响应速度、上下文增长 |
| 发送者与客户端（哪台设备发的消息） | 用户条目与轮次 `from` | 按设备统计、显示来源 |
| 谁停止了这一轮、谁回答了请求、何时回答 | 轮次 `stoppedBy`；请求条目 `answeredBy`、`completedAt` | 等待时间、操作记录 |
| 消息是直接开始、排队还是插话 | 用户条目 `delivery` | 统计插话与排队 |
| 条目的结束时间 | 条目 `completedAt` | 工具耗时 |
| 生成回答的模型 | 助手条目 `model`（Claude） | 一轮内多个模型（子代理）的区分 |
| 原生会话的 Agent 版本、模型、看到的最后位置、没读到的消息、适配器状态 | `threads` | 会话迁移时只补对方没看过的内容 |
| 标题是自动生成还是有人改过 | 对话 `titleSource` | 自动起标题时不覆盖手改的 |
| 失败的原生错误码 | 失败 `code` | 以后细分失败类别 |
| 附件的 SHA-256 | 附件 | 去重、缓存 |
| 扩展附在轮次上的数据 | 轮次 `ext` | 如 automation 记下这一轮来自哪个定时；这一轮接着哪一轮在内核字段 `continuesTurn` |
| 各 Agent 的原始收发（打开 `ORZEN_TRACE` 时，保留 7 天） | `traces/` | 排查问题、录制测试样例 |

### 失败、用量与发送者

- **失败类别**：`usage_limit`（带 `resetAt`）、`context_full`、`auth`、`model`（模型不存在或账号无权使用）、`provider`、`transport`、`refused`、`host_restart`、`unknown`。`usage_limit`、`auth`、`model` 失败与停下一样，让排队的消息暂停。
- **用量**：每一轮按模型记录输入、输出、缓存读取、缓存写入、费用；Agent 提供时加上请求次数（Claude Code 的 SDK 方式按消息编号数出每个模型的调用次数）。用量统计只包括经过 Host 的工作；统计记在 `usage` 扩展自己的账上，删除对话、分叉对话都不改变它。
- **发送者**（用户消息与轮次的 `from`）：`{kind: "user"}`、`{kind: "agent", conversationId}`、`{kind: "extension", name}`。扩展替用户发出、却不是用户打的字（任务板指派的任务）在用户一类加 `via`（那个扩展的名字）。两端据此把不是用户打的消息放在左边并写明来源，见 [relayed-messages.md](relayed-messages.md)。
- **对话来源**（`origin`）：`{kind: "user"}` 或 `{kind: "extension", name, role}`；子对话的 `parentId` 指向父对话。

### 存储与清理

数据目录里每类数据保留多久，都由 Host 自动清理：

| 数据 | 保留多久 | 什么时候清理 |
|---|---|---|
| 对话记录（数据库） | 对话在就留着，归档的也留着（取消归档后照常能看）；删除对话时连同子对话一起删，只留带 `deletedAt` 的标记供其他设备同步 | 删除对话时 |
| 文件快照 | 一轮的快照留 30 天；对话归档满 7 天删掉它的全部快照（子对话跟着父对话算）；删除对话时马上删；还原前预览用的快照留 1 小时；仓库没有跟踪、超过 10 MB 的文件不进快照 | Host 启动 10 分钟后一次，之后每天一次；`checkpoints.sweep` 立即清理，见 [checkpoints](#checkpoints) |
| 附件 | 有消息引用就留着（归档对话的也留）；没有引用、上传超过一小时的删掉 | 每小时 |
| 运行时版本 | 当前版本和上一个版本（更新失败时自动回到的是更新前的版本，不靠这里） | 每次更新确认时，由启动器删除，见 [host-updates.md](host-updates.md) |
| 已处理的请求回执、已结束的任务 | 回执 1 天，任务 7 天 | 每小时 |

## 内核

### 状态转换

`core/transitions/` 是唯一修改状态的地方，每个函数在一个写入事务里运行：创建对话、修改设置、排队、开始一轮、插话、记录条目、打开与了结请求、结束一轮、记录原生会话、重启恢复。对话状态由它统一推算：有待回答的请求为 `waiting`，有运行中的一轮为 `running`，否则为 `idle`。运行器和服务只调用这些函数，不直接写记录。

**主机自己的请求**：扩展提问时不给对话（`HostApi.ask(null, …)`），请求就不属于任何对话：只放在内存里，不写数据库、不留记录，推给所有连接（`requests` 推送、`requests.list`），App 把它放在用户正在看的对话的输入框上方（排在这个对话自己的请求之后）；回答照常用 `request.respond`，扩展撤回（`signal`）或回答后它就消失。Webhook 发不带对话的 `request.opened`。ucu 扩展（认不出对话的系统框）和 login 扩展（重新登录提醒）这样用。login 扩展在登录到期前 3 天（和到期后）发提醒，选项是“重新登录”“明天再提醒”；重新登录后再问授权码（提问，输入框提示“贴授权码”），这台主机上打开登录页会自己完成，其他设备上贴回授权码；贴错了带上原因再问。完成后请求消失，结果只发一条通知（`notify`，不带对话）。设置里的“登录”（`login.start`）只返回登录页。测试用替身 `Host/test/fake-login.ts`（`ORZEN_TEST_LOGIN=1`）。

子对话（委派的子代理）不是用户正在看的地方，所以子对话里出现待回答的请求时，最上层的对话里同时出现一份副本（`request` 条目，带 `forwardedFrom`：子对话编号、原请求编号、子对话标题与 Agent；原请求带 `forwardedTo`）。最上层对话因此显示为 `waiting`。回答副本就是回答原请求；两者一起了结，子对话这一轮结束时副本也一起取消。

### 运行

原生会话无法续接时（适配器把失败归为 `session`，现在有两种：Codex 的 `invalid_encrypted_content` 这类，历史里有模型不接受的内容，发什么都失败；Claude Code 找不到要续接的会话记录，它默认删除 30 天没动过的记录（`cleanupPeriodDays`），2.1.340 在结果里写 `startup_failure_reason: resume_target_not_found`，更早的版本只报 “No conversation found with session ID”，2026-12-10 查到隔一个多月再收到消息的对话都这样失败、重试也一样），同一轮自动换一个新的原生会话：运行器关掉旧会话，新建一个空的原生会话记录，由 handoff 把对话记录写进去，再把这条消息发一次，对话里多一条提示，不重复消息。只试一次，再失败才算这一轮失败。Host 的对话记录为准，原生会话可以重建。“Codex 桌面版占用同一线程”不能这样处理，直接告诉用户去关掉它。

每个对话最多一个运行器。一轮运行中改模型、思考强度、快速模式或权限，等这一轮结束再交给会话；运行中换 Agent 也可以，这一轮照常用原来的 Agent 跑完，下一轮打开新 Agent 的会话。开始一轮时，运行器按对话当前的 Agent 找到这个 Agent 最近的原生会话并续接，没有就新开；新开或无法续接时记录一个新的原生会话。对话的 Agent 可以在空闲时修改，下一轮换成新 Agent 的会话；之前的内容由 handoff 扩展交给新 Agent，设置回到新 Agent 的默认值。Agent 在一轮中报告的实际模型与版本写入这一轮。

流式文字直接推送给正在查看的客户端，不进数据库；Host 每 400 毫秒把累积的文字写入条目一次。条目中超过 512 KB 的文字截断后保存。会话空闲 30 分钟、没有待回答请求时关闭。

### 停止

Host 正常关闭时，先把仍在运行的轮次以 `host_restart` 结束（状态记为 `failed`：没有人让它停，客户端按失败显示、可以重试；`interrupted` 只用于有人停止的轮次）、待回答的请求标为 `expired`，再关闭 Agent 会话；否则 Agent 进程先退出，这一轮会被记成 Agent 失败，重启后就不会被自动继续。没能正常关闭时（崩溃、断电），启动时做同样的事。

Agent 收到停止后 15 秒内没有结束这一轮，Host 先把这一轮记为已停止，再关闭它的会话进程；之后 Agent 关闭时报告的任何结果都不会改变这一轮。

Agent 自己开始的一轮（Claude Code 在后台任务完成后接着做）：适配器发出 `turnStarted`，Host 补建一轮，发送者是这个对话自己的 Agent（`from: {kind: "agent", conversationId: 本对话}`），之后和普通的一轮一样结束。

Agent 在后台继续的工作（例如 Claude Code 转到后台的子代理）：适配器在条目上写 `background: true`。这一轮结束时，它和它下面还在运行的步骤不跟着结束；之后送回的步骤仍归启动它的那一轮，Agent 报告结果时条目才结束。Agent 的会话关闭或退出时，还在运行的这类条目标为已中断（`interrupted`）；Host 没能正常关闭时，启动时同样处理。

会话的工具与说明：Agent 的会话在打开时拿到扩展给的工具和会话说明（`sessionAdditions`、MCP 入口）。扩展有变化（只更新扩展、不重启的更新，启用或停用扩展）时扩展宿主的 `revision` 加一；会话记下打开时的 `revision`，下一轮开始前不同就先关掉、接着原生会话重开，这一轮的 Agent 就有新的工具和说明；后台还有工作时不重开，等以后的轮次。

一轮完成时，对话的 `continues` 记下它接下来不用用户也会继续的原因：`background`（Agent 的会话还有后台工作，Claude Code 的后台命令、子代理、Monitor，Pi 转到后台的命令等，完成后它自己开始一轮）、`wakeup`（只剩它给自己约好的唤醒，CronCreate、`/loop`，到时间它自己开始一轮。唤醒只在 Stop 钩子的 `session_crons` 里给出，SDK 会话为此注册了 Stop 钩子；有唤醒时 Host 也不关闭空闲的会话，唤醒随进程存在）、`subagent`（子对话正在运行这个对话的 Agent 交给它的一轮，或它交给的工作在子对话的后台继续，例如 Pi 用 `delegate_task` 不等结果，子代理完成后把结果发回来）、`reply`（它用 `conversation_send` 或带对象的任务发给别的对话的消息还没有回话：对话里有扩展标为 `awaiting`、仍在进行的条目，一轮结束时这样的条目不随之结束，Host 重启也不结束；条目结束时重算。没有这一项时，交出工作的对话一轮结束就显示空闲，看起来像办完了）、`queue`（队列里的下一条消息马上开始，队列没有暂停）、`follow_up`（Agent 在这一轮用 `schedule_followup` 约了稍后继续，还没到时间；只记在约下它的那一轮，之后的轮次不再因此记下，否则对话会一直显示在等、新内容也不算未读）；都没有时为 `null`，一轮开始时清空。失败和停止的一轮不记。对话空闲时，继续的原因结束了却没有开始新的一轮，`continues` 重新计算：子对话的一轮结束（例如被停止，不会发回结果）时重算上层对话；Agent 报告后台工作结束（适配器的 `info` 事件带 `background: false`）15 秒后仍没有开始新的一轮时重算（实测 Claude Code 在后台工作结束约 1.5 秒后自己开始一轮，等待期间仍算后台在运行）；会话结束时后台工作随之结束，立即重算。约好的稍后继续、原因结束而没有开始新的一轮（被取消、跳过或失败）时同样重算。App 的列表把 `continues` 不为空的对话显示为在等（`follow_up` 可能要等几小时，还有未读时先显示未读）：时钟图标，与运行中的转圈一样亮，指针在旋转（分针 3 秒一圈、时针慢十二倍，减弱动态效果时不动），项目的圆点里算作运行中，不会像已经结束的对话那样打勾。通知据此不把这样的一轮当作“完成”。用户自己用 `automation.schedule` 设的定时消息不算。

空闲 30 分钟的 Agent 会话关闭（每个是一个 Agent 进程，Claude Code 约 300 MB），有后台工作的等工作结束；同时打开的会话数不设上限。完成超过 7 天的任务每小时清理。一个没有处理的异步错误只记日志，Host 继续运行；未捕获的同步异常仍会让 Host 退出并由 LaunchAgent 或 systemd 重启。

### 任务

任务是必须完成或定时执行的事，保存在 `tasks` 表：种类、所属对话、到期时间、唯一键、输入、进度、尝试次数。执行器按最早的到期时间设一个定时器，不轮询；到期后交给这个种类的处理函数。处理函数返回完成、失败、稍后重试或睡到某个时间（可带进度）；结果写回任务。Host 启动时，运行中的任务回到等待状态重新执行，所以处理函数要能安全地重复执行。唯一键保证同一件事只有一个任务。Mac 睡眠时定时器不触发，醒来后到期的任务立即执行。没有对应处理函数的任务（扩展已关闭）保持原样。

### 扩展

扩展是默认导出 `{name, description?, settings?, setup(host), stop?}` 的模块。内置扩展在 `src/extensions/<名字>/`，另外可以放进数据目录或从 npm、git 安装，可以开关、替换，App 按通用的显示与设置说明呈现它们；加载、安装、设置与通用显示见 [extensions.md](extensions.md)。`setup` 拿到的接口（`contracts/extensions.ts`）：

```
host.read      只读查询：对话（requireConversation 找不到时抛出 not_found）、子对话、轮次（可逐页遍历全部）、条目、待回答的请求、文字搜索、任务
host.agents    各 Agent 的状态；host.limits 读取某个 Agent 的账户额度
host.interrupt 停止一轮
host.resumeQueue 让暂停的队列继续
host.setConversationData  写入对话的 ext[扩展名]
host.putItem   在对话里写入或更新扩展自己的条目（种类必须是 x.<扩展名>.*）
host.on        订阅：turnEnded、requestOpened、conversationDeleted、conversationForked（新对话的复制轮次带 copiedFrom，按轮次保存数据的扩展据此复制自己的数据）、conversationMoved、backgroundInterrupted（重启中断了一轮结束后仍在后台运行的工作）、turnAbandoned（重启打断的一轮不会再续接）、changes
host.send      以扩展、某个对话的 Agent（asAgent，另一台主机上的对话写成 {machine, conversationId}）或调用方法的用户（asUser，来自 MethodContext.user）的身份发送
host.machines  用户的其他主机：列出、按名字找、等连上，调用对方同名扩展注册的方法（call/note），注册给对方调用的方法（handle），上线、离线、重启事件
host.delete / host.exportConversation / host.receiveConversation / host.attachmentPath
               删除顶层对话；导出整个对话（含子对话）去另一台主机；按原编号写入另一台主机导出的对话；附件在这台主机上的文件
host.send      带 fork 时把对话到某一轮为止分出为它的子对话，在里面发这条消息：子对话和这一轮先记下，
               原生会话在同一处分支、打开会话都算这一轮的启动；权限模式跟着原对话
host.generate  用某个 Agent 的模型单次生成文字（不保存会话）
host.setTitle  给对话起标题（不替换有人改过的）
host.nativeSessions / host.importSession  列出某个 Agent 的原生会话；把一个原生会话导入为对话
host.method    注册方法，客户端以 "<扩展名>.<方法>" 调用
host.tool      注册 MCP 工具，Agent 调用
host.tasks     注册任务处理函数、新建与取消任务（种类自动加上 "<扩展名>." 前缀）
host.hooks     sessionOpen：打开 Agent 会话前加入 MCP 服务、说明、环境变量，以及要写进原生会话的历史（`before` 是这一轮消息的位置，会话不能写入历史时为空）
               turnStart：一轮开始前给 Agent 补充上下文
host.state     读写扩展自己的数据；按对话保存的数据以对话编号为所有者（owner），对话删除时一起删除
host.settings / host.paths / host.push / host.notify / host.ask
               设置、文件目录、推给 App 的数据、通知、向用户提问，见 extensions.md
```

内核只提供通用的能力：适配器能力的转接（单次生成、读取原生会话）、记录的读写、和用户与外部打交道的通用元素，不含某个扩展专属的逻辑。

### 原始记录与样例

`ORZEN_TRACE=1` 时，每个适配器把收发的原生消息交给 `traces.ts`，按 Agent 和日期写入 `traces/<Agent>-<日期>.jsonl`，长字段截断，保留 7 天。`scripts/record-fixtures.ts` 用同样的记录录下真实的一轮，只保留映射用到的消息、替换本机路径，存为 `test/fixtures/` 下的样例，测试回放它们检查映射。

### MCP 入口

有扩展注册了 MCP 工具时，内核在每个 Agent 会话打开时加入一个名为 `orzen` 的 HTTP MCP 服务，地址 `http://127.0.0.1:<端口>/v2/mcp/<令牌>`。令牌是对话编号加上用 Host 保存的密钥（数据库的 meta 表）算出的签名，所以工具知道是哪个对话在调用；重启后仍然有效，跨过重启接着运行的 Agent 照样能调用。工具可以标“一开始就加载”（`ToolDefinition.alwaysLoad`），`tools/list` 给它带上 `_meta['anthropic/alwaysLoad']`，Claude Code 就不把它藏在工具搜索后面（对话互发的列对话、发消息、回复三个工具这样标，第一步就能直接调用）；其他 Agent 不看这个字段。只实现 MCP 的工具部分（`initialize`、`tools/list`、`tools/call`、`ping`），用 JSON 回复；`tools/call` 在客户端接受 `text/event-stream` 时改用事件流回复：工具运行期间每 20 秒发一次 `notifications/progress`（请求带了 `progressToken` 时，Pi 会带）或一行 SSE 注释，最后发结果。客户端一段时间收不到任何内容就会放弃（Claude Code 1 分钟，每收到数据重新计时；Pi 与 Node 的 fetch 默认 5 分钟），而委派的任务默认要等 20 分钟。不提供 GET 打开的服务端推送流。

## 协议

WebSocket 地址 `ws://<主机>:8765/v2/socket`，令牌放在 `Authorization: Bearer <令牌>`，无法设置请求头时用 `?token=`。每条消息是一个 JSON：

- 请求 `{"id": 1, "method": "...", "params": {...}}`，回复 `{"id": 1, "result": ...}` 或 `{"id": 1, "error": {"code": "...", "message": "..."}}`。`message` 是给人看的中文说明；App 按 `code` 区分情况：

  | `code` | 含义 |
  |---|---|
  | `not_found` | 对话、轮次、条目、请求、附件、文件夹或 Agent 不存在 |
  | `invalid` | 参数不对：缺少参数、消息为空或太长、时间无效等 |
  | `busy` | 对话正在运行，要先停止；排队的消息已经开始运行 |
  | `expired` | 请求已经被回答或取消 |
  | `unsupported` | 这个 Agent 或这个对话不支持，例如插话、worktree |
  | `forbidden` | 超出允许的范围，例如浏览个人目录以外的文件夹 |
  | `conflict` | 要改的内容在读取之后已经变了，例如 `files.write` 的 `baseSha256` 不符 |
  | `unknown_method` | 没有这个方法（扩展没有加载时也是这样） |
  | `internal` | 其他意外错误，包括 Agent 进程报的错 |
- 连接 `ws://<地址>/v2/socket`，令牌放在 `Authorization: Bearer` 或 `token` 参数里：主令牌，或设备自己的令牌。设备的令牌用它的设备证书换：`POST /v2/session`，不需要令牌，先 `{}` 得到 `{nonce, hostId}`，再交 `{certificate, nonce, proof, previous?}` 得到 `{device, token, host}`（见 [connection.md](connection.md)）。设备存在 `state` 表（只保存令牌的 SHA-256），被撤销的设备从表里删掉；发送者记录带设备编号（`deviceId`），`hello` 的结果里也有这个连接的 `device`。
- 主机与设备的管理（只接受主令牌和你的设备）：`machines.state` 返回这台 Host 的编号、名称、公钥、是否已加入你的设备与证书由哪把共用密钥签发、路线、知道的主机及是否连着，以及你撤销了的主机与客户端的编号（`revoked`：客户端连上任一主机时，据此去掉在别的客户端上被移除的主机）；`machines.enroll({owner, certificate, machines})` 收下共用密钥签的证书和其他主机的路线，这台主机就此加入你的设备；`machines.revoke({revocation})` 撤销一台主机或一个客户端（被撤销的主机收到后清除自己的证书与知道的主机，不再属于你的设备）；`machines.install({name?})` 给新的 Linux 服务器一行安装命令（30 分钟内有效、只能装一台），`machines.installStatus({id})` 返回那台服务器装好后的回报 `{hostId, name, routes, token}`，见 [connection.md](connection.md#添加服务器)。安装用的 `GET /v2/install/script?t=`、`POST /v2/install/joined` 与 `/v2/update-bundle` 凭票据访问，不用令牌。其他 Host 连 `/v2/machines`，不用令牌，在连接里出示证书、签名对方给的随机数，见 [cross-machine-conversations.md](cross-machine-conversations.md)。
- 推送 `{"type": "changes", "seq": N, "conversations": [...], "turns": [...], "items": [...], "tasks": [...]}`：对话摘要的变化发给调用过 `sync` 的连接；轮次、条目、任务只发给正在查看该对话的连接。
- 推送 `{"type": "delta", "conversationId", "itemId", "offset", "text"}`：流式文字，不进数据库，没有序号。`offset` 是这段文字之前的长度；客户端本地长度不同时忽略，等下一次带序号的条目更新。
- 推送 `{"type": "host", "host", "methods"}`：扩展增删或重新加载、Host 不重启换上新版本之后，发给所有连接，内容同 `hello` 里的这两项。
- 推送 `{"type": "requests", "requests": [...]}`：这台主机自己的请求（不属于任何对话，见下面的“主机自己的请求”）有增减时，把现在的全部发给所有连接；连上时用 `requests.list` 取一次。

条目里超过 16 KB 的文字在推送时截断，条目的 `truncated` 列出被截断的字段，客户端需要时用 `item.get` 取完整内容。客户端忽略不认识的字段。截取文字（对话的 `preview`、推送时的截断）不切开占两个 UTF-16 单位的字（如“𝕏”、表情）；仍带半个字的文字（库里已存的、Agent 给的）在发给客户端前换成替代符号：Swift 的 JSON 解码器遇到半个字就判整条消息无效，客户端会丢掉这条推送或回答，2026-12-19 一个对话的预览截在“𝕏”中间，手机上那一轮一直显示在运行。

`protocol/fixtures/` 是客户端收到的消息样例（`hello`、`agents.list`、`message.send`、`conversation.watch`、`item.get` 的结果，`changes` 与 `delta` 推送，错误回复），覆盖每种条目与请求；另有扩展部分（`test/protocol-extensions.test.ts`）：扩展列表与设置说明、扩展推送与通知、带 `display` 的四种扩展条目、子代理树、团队、改动、文件、额度、用量、标题、偏好、搜索、定时、命令、已归档的结果，以及 Host 发给 Webhook 的两种事件。Host 的测试按同样的流程生成并逐个比对，协议变化会先在这里失败；确认改动后用 `UPDATE_FIXTURES=1` 重新生成，再改客户端。Swift 客户端的测试解析同一组文件。

| 方法 | 参数 | 作用 |
|---|---|---|
| `hello` | `client`、`language` | `language` 是 App 正在显示的语言（`en`、`zh-Hans`），Host 自己的文字按它发给这个连接，不带时是中文。主机编号、名称、版本、协议版本、当前序号、可用的方法（扩展的方法在内）。`client` 只在主令牌连接时采用，客户端的名称以它的设备证书为准。`update` 是最近一次更新的结果 `{id, from, to, result, reason?, hot?, at}`（`committed` / `rolled-back` / `refused`；`hot` 表示没有重启），没有启动器或还没更新过时为 `null`；`updates` 表示能否在使用中更新 |
| `host.update` | | 从配置的来源更新这台 Host，立即返回 `{id}`；没有启动器或没有来源时 `unsupported`，已有更新在进行时 `busy`。见 [host-updates.md](host-updates.md) |
| `host.rename` | `{name}` | 你改这台主机的名字（1 到 60 个字），存进 Host 的数据库，重启后仍然有效、优先于 `ORZEN_HOST_NAME`；返回新的 Host 信息，并当场推给所有连着的 App（`host` 消息）和连着的其他主机（它们记下旧名字，按旧名字仍找得到这台）。只接受主令牌和你的设备 |
| `host.updateStatus` | | 本次运行里更新的进度 `{status: idle \| staging \| switching \| failed, id, step?, error?}`；切换之后 Host 重新启动，结果看 `hello.update` |
| `devices.list` | | 只限主令牌和你的设备。连过这台主机的客户端：编号、名称、系统、最近在线 |
| `devices.invite` | `id`、`blob` | 只限主令牌和你的设备。存一份加密的邀请，十分钟内由新设备凭链接取走一次（`POST /v2/invite`） |
| `agents.list` | | 各 Agent 是否装了（`installed`：能启动，或程序答得出版本，没登录也算；借用别台的 Claude Code 能用时算）、是否可用（装了但没登录的不算可用，原因是“某某没有登录”：Claude Code 读 `claude auth status`，Codex 读账号，Antigravity 运行 `agy login --status`（1.5.28 起有，退出码 0 已登录、1 没有登录；它自己去找登录，各版本放的地方不同，1.5.32 不在以前的登录文件和钥匙串里；更早的版本没有这个命令，照旧看以前的登录文件和 Mac 钥匙串里的 gemini/antigravity 一条；答不出时算不知道，照常可用），Pi 看有没有能用的模型；OpenCode 和 DeepSeek 不需要登录）、版本、模型与思考强度（含没选时的默认强度 `defaultEffort`：Codex 取模型目录的默认值，Claude Code 只读一次它的设置（`get_settings`）：现在要跑的模型用它算好的强度，其他模型用用户给这个模型的 `modelSettings`、再没有用全局的 `effortLevel`，都没有就不给。不逐个切换模型去读：空闲时切到需要额外用量的模型（Fable 5、Fable 5.1）会向模型发一次请求、按额外用量计费，2026-12-11 一位团队账号用户因此每 5 分钟被计一次，2.1.345 的调试日志实测，切到普通模型和启动时指定这类模型都不发，Pi 取设置里给这个模型的 `modelThinkingLevels`，没有时取 `defaultThinkingLevel`，再没有为 medium，模型没有这一档时按 Pi 的规则取相近的）、快速模式（模型有 `fast` 时可开，值是 Agent 对代价的说明）、权限模式（编号、显示名称、说明）、能力（`usageWindows` 表示已识别的账号能提供用量窗口，独立于数字读到的时间）、斜杠命令（缓存 5 分钟）、`setup`（同 `agents.detect`：有桌面 App、缺命令行工具或没登录时的安装和登录命令，设置的 Harness 页最上面列出） |
| `agents.models` | `agent` | 模型在 OrZen 里挑选的 Agent（`capabilities.modelChoice`，现在是 OpenCode 与 DeepSeek）的全部模型：`models` 每项 `id`、`name`（原名）、`alias?`（备注名）、`shown`，按保存的顺序、勾选的在前；`default` 是生效的默认，`chosenDefault` 是用户设过的，`ownDefault` 是 Agent 自己的默认（不知道时为 null，页面按它推算取消勾选后的默认）（见[模型的选择](#模型的选择)） |
| `agents.setModels` | `agent`、`order`、`shown`（`null` 为全部）、`names`、`default` | 只有主人能用；`shown` 为空数组时拒绝。保存后向各客户端推一个 `agents` / `changed` |
| `agents.detect` | | 首次启动用：这台主机上运行的每个 Agent 装了没有（`installed`、`version`）、登录没有（`signedIn`，没装或看不出时为 `null`；Claude Code 读它的登录，Codex 读账号，Pi 看有没有能用的模型，Antigravity 运行 `agy login --status`），以及 UCU（`~/.local/bin/ucu`）装了没有。这家的 Mac 桌面 App 在、命令行工具却没装或没登录时带 `setup`：`missing`（`program` 或 `signIn`）和官方的安装、登录命令（`install`、`signIn`）；没装命令行工具、但有桌面 App 的也列出。只读，不安装、不开始登录；别的主机运行的 Agent 不列 |
| `agents.commands` | `agent`、`cwd?` | 这个 Agent 在某个工作目录下的斜杠命令，包括项目自己的 Skill（带 `skill: true`：Claude Code 是 SDK 没标 `builtin` 的命令，Codex 是 `skills/list` 列出的，Pi 是 `source` 为 `skill` 的）；不给 `cwd`（闲聊、没选目录的新对话）时在闲聊总目录下取，Codex 不给目录就不列 Skill；输入框里以 `/名字` 开头的消息由 Agent 执行 |
| `sync` | `since`、`previews?` | `since` 之后变化的对话摘要（0 表示全部未归档、未删除的），之后持续推送。带 `deletedAt` 的是已删除的对话，客户端移除它。`previews: false` 不带每个对话最后回答的开头（列表用不到，约占第一次同步的三分之一） |
| `conversation.watch` | `id`、`since`、`limit`、`known?` | 开始查看：变化不超过 500 条时返回增量（`mode: "delta"`），否则返回最近 `limit` 条（默认 60，`mode: "window"`）、近期与未完成的轮次、窗口之外仍在等待的请求、未完成的任务 |
| `conversation.outline` | `id`、`known?` | 对话的段：`epoch`（重新切过就换）、`seq`、`sections`（每段的概况），`keep` 是 App 手里前多少段没变。`known` 是 App 手里那份的 `{epoch, since}`；`conversation.watch` 与 `conversation.open` 带它时，回答里有同样的 `outline`，`window` 时另有最后几段的内容 `sections`，不再有 `items` |
| `conversation.sections` | `id`、`starts` | 这些段的内容（一次最多 24 段）：`items`、`turns`，以及切成几部分的长轮次里每一部分都要的条目 `around`；子代理的步骤不在内，只在条目上标 `inner`。已经不是段开头的略过 |
| `conversation.inner` | `itemId` | 一个条目里的全部步骤（子代理的） |
| `conversation.find`、`conversation.media` | `id`、`text` | 可能含有这些字、可能有图片视频的段的开头；App 取来再核对 |
| `conversation.place` | `id`、`turnId` 或 `itemId`，或 `after`、`until` | 一轮或一个条目在哪一段、什么位置；后一种是这段时间里第一个结束的一轮（点通知时从哪里读起） |
| `conversation.prompts` | `id`、`before?`、`limit?`、`typed?` | 你发过的消息与它们的回答的开头，从新到旧：输入框向上翻、Mac 左侧的标记 |
| `conversation.subagents` | `id` | Agent 自带的全部子代理与各自最后说的话 |
| `conversation.unwatch` / `conversation.open` | `id` | 停止查看 / 只读取不查看 |
| `conversation.history` | `id`、`before`、`limit` | `position` 之前的更早条目，及这些条目所在的轮次（`turns`） |
| `conversation.update` | `id`、`title`、`pinned`、`archived`、`read`、`agent`、`model`、`effort`、`permissionMode`、`notifications` | 修改；会话开着时设置立即生效；`agent` 只能在空闲时修改。`notifications` 是这个对话的通知设置：`default`（去掉设置）、`needs_you`（只通知需要用户的：请求、失败、`notify_user`）、`off`，随 Webhook 事件发出。`read: true` 把 `readAt` 记为当前的 `activityAt`，`read: false` 清空 `readAt`（标为未读），所有设备同步；没有 `readAt` 或 `activityAt` 晚于 `readAt` 即为未读 |
| `conversation.rewindPreview` | `id`、`turnId` | 返回目标及之后全部有效的已结束轮次（编号、原文、时间），不受客户端 20 轮窗口限制；查询不修改记录。 |
| `conversation.rewind` | `id`、`turnId`、`text?`、`attachmentIds?` | 回到这一轮之前：它与之后的轮次标为已回退（`reverted`），各 Agent 的原生会话在保留的最后一轮处分支；带 `text` 时随后发送，用于编辑后重来。运行中拒绝（`busy`）。见 [branching.md](branching.md) |
| `conversation.fork` | `id`、`throughTurnId`、`title?` | 分出新对话：复制到这一轮为止的内容，原生会话在同一处分支，新对话带 `forkedFrom`；原对话不变。复制时还在进行或待回答的记录（等回答的消息、请求、后台命令）在新对话里记为已结束，回答只回到原对话；以前分叉留下没结束的复制品，Host 启动时结束 |
| `conversation.delete` | `id` | 删除对话及其所有子对话，正在运行时拒绝（`busy`）。各 Agent 自己的原生会话记录一起删除（它有过的每一个，含回退的分支与导入时的原会话，从最新的删起；别的对话还持有的不删；Agent 删不掉的写进日志）：Claude Code 删会话记录、子代理记录、可撤销的文件与环境（`file-history/<编号>`、`session-env/<编号>`），先等仍在运行这个会话的 Claude Code 退出；Codex 用 `thread/delete`，还被分支引用的线程和不支持删除的旧版本改为归档；Pi 删会话文件。工作目录里的文件保留；记录只留下带 `deletedAt` 的标记供其他设备同步；附件在没有消息引用、上传超过一小时后由每小时的清理删除 |
| `conversation.move` | `id`、`cwd` | 把顶层对话连同同一文件夹里的子对话移到另一个文件夹（完整路径，须存在），正在运行时拒绝；在聊天根目录下即为聊天，否则为项目。各 Agent 的原生会话跟着移过去，Agent 在新文件夹里接着用、也在那里列出它：Claude Code 与 Pi 把会话文件移到新文件夹对应的目录（Pi 还改写第一行记的文件夹）；Codex 按线程开始时的文件夹列出线程、续接时换文件夹也不变，所以在新文件夹里分支出一份副本，对话接着用副本，原线程（副本读它的历史，删不掉）归档，记录里两个都留着，删除对话时先删副本再删原线程；以后的回退分支也在当前文件夹里，原线程已归档时先取消归档再分支。移动后发出 `conversationMoved`：chats 扩展整理从聊天移出时留下的聊天文件夹，里面没有文件（空文件夹与 `.DS_Store` 不算）就删掉，有文件就移到新文件夹下的 `OrZen Chats/<原名>`，还有别的对话在用就不动。返回 `{conversation, failed}`，`failed` 是原生会话没能移过去的 Agent |
| `project.delete` | `cwd` | 删除在这个文件夹开始的全部顶层对话（含已归档），每个都像 `conversation.delete` 一样连同原生会话；有对话正在运行时拒绝；文件夹与里面的文件不动。返回 `{deleted}` |
| `conversation.archived` | `before`、`limit` | 已归档的对话，按活动时间从新到旧分页，`before` 传上一页最后一个的 `activityAt` |
| `message.send` | `requestId`、`conversationId` 或 `create`、`text`、`attachmentIds`、`delivery` | 见下文 |
| `turn.interrupt` | `conversationId` | 停止正在运行的一轮；排队的消息随之暂停 |
| `requests.list` | — | 这台主机自己的请求（`{"requests": [...]}`），形状同待回答的 `request` 条目，没有对话、不进数据库 |
| `request.respond` | `itemId`、`answer` | 回答权限或计划（`{"decision": "allow" \| "allowForSession" \| "deny", "message"?, "permissionMode"?}`）或提问（`{"answers": {"q1": ["blue"]}}`）；`itemId` 可以是子对话请求在上层对话里的副本 |
| `attachments.hold` | `ids`（至多 100 个） | 这些附件还在某个 App 的草稿里没发出：清理时上传满一小时也不算没用，最后一次标记 30 天后才清理。App 在附件传完、打开带附件的草稿时调用 |
| `queue.remove` / `queue.resume` | `turnId` 或 `conversationId` | 取消排队的消息；继续暂停的队列 |
| `item.get` | `id` | 完整条目 |
| `task.cancel` | `id` | 取消等待中的任务 |
| `<扩展名>.<方法>` | | 扩展注册的方法，如 `files.list`、`delegate.tree` |

`message.send`：

- `requestId` 由客户端生成；同一个 `requestId` 重发直接返回第一次的结果，不会重复运行。
- 新对话不传 `conversationId`，传 `create: {agent, kind, cwd?, model?, effort?, permissionMode?}`；对话与第一轮在同一次调用里创建。`chat` 由 Host 在聊天根目录下建立 `日期-随机编号` 文件夹。新对话在对话、第一轮和这条消息记下后就回复，不等 Agent 启动（启动可能要一两秒），App 随即打开它，消息已在正文里；之后启动失败的，记为这一轮失败。扩展在 Host 内部建的对话（子代理、团队成员）仍在 Agent 启动后才返回；旁问和新对话一样，记下就返回。
- 没有运行中的一轮时直接开始（`delivery: "started"`）。正在运行时：`delivery` 为 `queue` 则排队（`queued`），为 `steer` 则插入当前一轮（`steered`），为 `auto`（默认）则在 Agent 支持插话时插话，否则排队。一轮结束后 Host 按顺序开始下一条排队消息；被停止的一轮会暂停队列，直到 `queue.resume` 或再次发送；暂停的队列里最后一条消息被取消后，暂停随之解除。

附件走 HTTP：`POST /v2/attachments?conversationId=<可选>`，请求体是文件内容，`Content-Type` 为文件类型，`X-File-Name` 为 URL 编码的文件名，单个不超过 1 GB（几分钟的视频；上传不设超时，经远程路线的大文件要传很久）；下载支持 Range 与 HEAD，令牌也可放在 `?token=`；返回的编号放进 `attachmentIds`。`GET /v2/attachments/<编号>` 下载。`GET /healthz` 不需要令牌，返回主机编号、名称、版本与协议版本。由启动器运行时，确认之前所有 HTTP 与 WebSocket 请求回 503，`/healthz` 回 503 与 `"status": "starting"`。

## Agent 适配层

适配器实现 `AgentDriver`（探测状态、打开会话）与 `AgentSession`（发送、插话、停止、修改设置、关闭），接口在 `contracts/agents.ts`。探测状态需要启动进程或发送请求，结果由 `agents/status.ts` 的 `ProbeCache` 保存：成功的结果保留 5 分钟；成功过的 Agent 探测失败时先返回上次的结果、30 秒后重试，连续失败 10 分钟才报告不可用；从未成功过的立即报告不可用、30 秒后重试；同时到达的请求共用一次探测。打开会话时传入：要续接的原生会话、工作目录、模型、思考强度、权限模式、说明文字、MCP 服务、环境变量、这个原生会话上次保存的适配器状态。每轮输入带消息编号、文字、附件和扩展补充的上下文。

适配器把 Agent 的输出转成统一事件：条目的新建与更新（已归入统一种类）、流式文字、请求与取消、一轮结束（状态、失败、按模型的用量、耗时）、信息（模型、权限模式、上下文用量）、适配器状态、会话结束。

**默认权限：** Claude Code、Codex、Pi 都有选项 `defaultPermissionMode`（Mac 设置里每个 Harness 的“默认权限”，按主机保存），新对话、导入的对话和换 Agent 时没有指定权限就用它。初始值是完全放开：Claude Code 的 `bypassPermissions`、Codex 的 `full-access`、Pi 的 `default`。子代理换 Agent 时同样用它；旁问跟着原对话的权限（见 aside 一节）。已有对话保持原来的权限。

适配器可以声明选项（`AgentDriver.options`，与扩展的设置同一种格式），说明它在这台主机上怎样运行 Agent，例如 Claude Code 的客户端名。Host 把值存在 `state`（`host` / `agent-options`），启动时与修改时交给适配器的 `configure`；`agents.list` 的每个 Agent 带 `options`（说明与当前值），`agents.configure({agent, values})` 修改（只限主令牌和你的设备，`null` 恢复默认），App 按通用的设置表单显示。

模型可以带 `light`，表示又快又便宜、适合起标题这类小事，titles 据此挑模型。模型可以带 `runs`，表示它现在代表列表里的另一个模型：Claude Code 的“默认”按它的说明开头的模型名（“Opus 5.5 · …”）标成 `opus`，App 据此显示实际的模型。

能力声明（没有声明的按不支持处理）：`history`（打开会话时写入历史，写好后发 `historyWritten`）。`import`（能列出并导入这台主机上的原生会话）由 Host 按适配器有没有 `listSessions` 与 `readSession` 填写，App 的“导入旧会话”只列这些 Agent。

`agents/tools.ts` 按工具名把 Claude Code 风格的工具归类（`Bash` → `command`，`Read`/`Grep`/`Glob`/`LS` → `search`，`Write`/`Edit`/`MultiEdit`/`NotebookEdit` → `file_change`，`WebSearch`/`WebFetch` → `web`，`Task`/`Agent` → `subagent`，`TodoWrite` → `todo`，`ExitPlanMode` → `plan`，`mcp__服务__工具` → `tool`），Claude 与 ACP 适配器共用。

### Claude Code

- 通过 Agent SDK 的 `query()` 运行用户自己的 `claude`：环境变量取自登录 shell；加载用户、项目、本地三层设置；系统提示词用 `claude_code` 预设，追加 Host 与扩展给出的说明；MCP 服务通过 `mcpServers` 加入，受信任的服务（Host 自己的 `orzen`）的工具在 `canUseTool` 里直接允许；权限模式默认 `default`（逐项确认）。
- 每个对话一个长期运行的进程，以流式输入接收消息；新会话由 Host 生成会话编号（`sessionId`），之后用 `resume` 续接。用户消息带 Host 的条目编号作为 SDK 的 `uuid`；图片作为内容块发送，其他文件写成 `@"路径"`，附件目录加入可读目录；扩展补充的上下文作为单独的文字块放在消息前面。
- 条目编号：流式片段与随后的完整消息都按“API 消息编号 + 块类型 + 该类型的序号”命名，工具调用用工具编号，工具结果合并到对应的工具条目。子代理的消息挂在启动它的 `subagent` 条目下，不做流式。
- 工具的参数边生成边到（`input_json_delta`）：短字段在前（文件路径、命令），长字段在后（整个文件的内容），`PartialInput` 每当又有一个顶层字段完整就把已完整的字段交给条目，步骤一出现就带文件名，不用等整段参数写完；超过 4000 字还没完整的字段不再逐段读，整段参数随完整消息到来。
- 插话（用户的，或别的对话发来进入这一轮的消息，`joined.ts`）按主循环有没有工具调用在写、在跑或排队分两种送法。有时用 `priority: "next"`：Claude Code 让这一条回复里的调用全部做完，再在下一次请求模型前收下消息，一个调用也不取消。没有时（在写文字或思考）用 `"now"`，马上中止正在写的文字；被打断的那一段以 `terminal_reason` 为 `aborted_streaming`/`aborted_tools` 的结果结束，这个结果不结束这一轮，用户停止时同样的结果结束这一轮并标为已停止。调用在跑时用 `"now"` 会取消它：正在跑的外接工具报“interrupted before a result was received”，排队的报“The user doesn't want to take this action right now. STOP…”，模型以为用户拒绝而停下来等；正在写的调用整个丢掉，也不告诉模型（2026-12-12 一天 87 个调用被取消，其中 24 个说成用户拒绝；2.1.337、2.1.340、2.1.345 实测都一样，那天多是因为对话之间加入运行中的消息从每天几十条增到 212 条）。
- 用 `"next"` 等着的消息每秒查看一次挡住它的调用：主循环正在等的子代理马上用 `backgroundTasks(工具调用编号)` 转到后台，前台命令跑满 10 秒转到后台（相当于终端里的 Ctrl+B；不到 10 秒的快要结束，不转；排在后面的开始之后再算），转不了的（外接工具、借用的主机上的命令）最多等 2 分钟。等用户回答或授权的：用户自己发来消息时马上撤回，别的对话发来时等 2 分钟再撤回，撤回的结果写明用户没有拒绝、是为了送达新消息。到 2 分钟还挡着的才中断：用 `cancelAsyncMessage` 取回消息，换一个新编号以 `"now"` 重新发送（原编号的会被 Claude Code 当成重复而静默丢掉，2.1.345 实测），前面加一段说明：是 OrZen 为送达消息中断的，用户没有拒绝，没做的要重做。
- 命令转到后台后，调用立即返回，结果里 Claude Code 写的是“用户手动转到后台”；Host 的 `PostToolUse` 钩子用 `updatedToolOutput` 改成普通的后台说明，前面加一句真实原因。原因不能放在钩子的 `additionalContext` 里：实测 8 次里有 5 次，Haiku 把后面的消息当成工具输出夹带的文字而不理会。用户写的插话带 `origin: {kind: "human"}`，原因相同。
- 停止时，Claude Code 还没开始处理的插话用 `cancelAsyncMessage` 取出来，否则它会在停止之后自己跑一轮。适配器用 `messageRead` 告诉内核每条插话有没有被收下，没收下的记在原生会话的 `unread` 里（停止时还没开始处理的开头那条也是），由内容交接随下一条消息带上，不管是谁发的、中间会话有没有关闭或主机有没有重启（见下面的 handoff）。
- 一轮最后的回答写完、结果还没报回时插进来的消息，Claude Code 不放进这一段，而是在结果之后单独再跑一次，那一轮会被记成对话自己开始的，回答也不会发回发消息的对话。适配器记下插进这一轮、Claude Code 还没开始处理的消息：Claude Code 对每条带编号的消息报告排队、开始、完成（`command_lifecycle`，SDK 的类型里没有），每次运行的结果和回答也带它收下的消息编号（`user_message_uuids`）。结果报回时还有没开始处理的，这一轮不结束，等 Claude Code 回答完它再结束，于是它在加入的那一轮里得到回答，回答照常发回给发消息的一方。压缩进行中插进来的消息同样记在这里（见 [compaction.md](compaction.md)）。Codex 和 Pi 在同样时机的问题与处理见下面各自一节。
- 转到后台的命令接着运行，条目保持运行中并带 `background: true`，结束时 Claude Code 发出带同一工具调用编号的 `task_notification`，Host 用它的状态和摘要结束条目，Claude Code 随后自己开始一轮处理结果。Claude 自己用 `run_in_background` 开的命令同样处理。
- 转到后台的子代理（以及 Claude 用 `run_in_background` 开的）立刻回一句“已在后台启动”，条目继续运行并带 `background: true`；它完成或被停止时 Claude Code 发出 `task_notification`，`summary` 是子代理最后的回答（经 SubagentHandback 交回的用 `handback_report`），用量在 `usage`，Host 用它结束条目。之后 Claude Code 通常自己开始一轮处理这个结果。做完的后台子代理被主循环用 SendMessage 发了消息时会接着工作：Claude Code 发出同一个 `task_id` 的 `task_started`，但 `tool_use_id` 是 SendMessage 那次调用的编号，之后的 `task_progress`、`task_notification` 也带这个编号，子代理自己的消息仍挂在最初的 Agent 调用下（2.1.318 实测）。适配器按 `task_id` 记下最初的调用，把这一次记回原来的子代理条目：重新标为运行中（清掉完成时间和旧的进度），结束时再写一次结果。Host 重启后没有这份记录，从会话记录旁边的 `subagents/agent-<task_id>.meta.json` 读 `toolUseId`。会话里是否还有后台工作看 `background_tasks_changed`（不算 `ambient` 的）。
- 子代理进度摘要：适配器选项“子代理进度摘要”（`progressSummaries`，默认关）打开时，SDK 会话带 `agentProgressSummaries`。子代理有新进展时，Claude Code 最多约 30 秒发一次 `task_progress`，`summary` 是一句它正在做什么；子代理报告之前，Host 把它记为条目的 `progress`，App 的子代理面板在它运行时显示这一句。实测（2.1.318）：由程序打开时，Claude Code 总是复制子代理的对话、用子代理自己的模型写（一次约读 2.5 万缓存 token），而且写英文，任务是中文、语言设成简体中文也一样；只有它自己的终端可能按服务端开关改由 Haiku、按任务的语言写，所以默认关。
- 以 `--thinking-display summarized`（SDK 的 `extraArgs`）启动：不加时 Claude Code 交给程序的思考没有文字（2.1.308 实测）。思考开不开仍按用户自己的设置。
- 压缩：`status` 为 `compacting` 时就记一条运行中的 `compaction`，之后的压缩点（`compact_boundary`）结束同一条；压缩失败（状态里 `compact_result: failed`）记为失败并带上原因。上下文用量（`getContextUsage`）在一轮结束后读，压缩点之后也马上读一次：一轮中途的自动压缩不用等这一轮结束，列表和两端就显示压缩后的值（实测压缩点之后读到的与这一轮结束后的相同）。
- 一轮结束时按结果判断完成、失败或停止。用量取 `modelUsage`（按模型累计，含子代理与压缩），每轮取与上一轮的差值；累计值作为适配器状态保存在原生会话上，续接后接着算。`usage` 字段只含主循环，不用。
- 额度：`rate_limit_event` 状态为 `rejected`（且没有使用超额额度）时记下重置时间；这一轮失败时归为 `usage_limit` 并带上重置时间。助手消息的 `error` 为认证类时归为 `auth`，为 `model_not_found` 时归为 `model`。
- 权限经 `canUseTool` 转成请求：AskUserQuestion 是提问，答案按问题文字写回；ExitPlanMode 是计划确认；其他是权限，“本会话允许”时把 SDK 给出的规则建议一并返回。
- 完全放开时 Claude Code 仍会为自己的 rm 检查询问：目标在运行前无法确定（变量可能为空、`cd` 之后的相对路径、命令替换的输出、`sh -c` 脚本里拼出的路径）或指向 `~` 这类目录，原因以 `Dangerous rm operation` 开头。这类询问不发给用户，Host 直接拒绝并把原因交给模型，模型改成写明路径的命令再执行，与 Codex 在 never 策略下拒绝 `rm -f` 相同。用户自己设置的 ask 规则（`matchedAskRule`）和其他检查（如写 `.git`）照常询问。会话当前模式取自打开时的设定、`setPermissionMode` 和 Claude Code 报告的模式变化。`CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS` 在注册了 `canUseTool` 或 `PermissionRequest` 钩子的会话里不起作用，Host 用不上它。
- 运行中修改：模型用 `setModel`，思考强度用 `applyFlagSettings`，权限模式用 `setPermissionMode`。一轮进行中改的模型和思考强度等这一轮结束再改；权限模式马上改，这一轮接下来的工具就按新模式问或不问（借用另一台主机的 Claude Code 也一样）。启动时总是带 `allowDangerouslySkipPermissions`：不带时，以其他模式启动的会话拒绝切到“完全放开”（`bypassPermissions`）。
- 客户端名：SDK 默认把请求标为 `sdk-ts`，这样的请求按约 1.7 倍计入 5 小时额度（[claude-code#97074](https://github.com/anthropics/claude-code/issues/97074)）。适配器的额度修复选项（`entrypoint`，默认开）打开时，SDK 会话带上 `CLAUDE_CODE_ENTRYPOINT=<名字>`，做法与 T3 Code 的修复（[#25597](https://github.com/pingdotgg/t3code/pull/25597)）相同。名字和选项名在身份设置里（`ORZEN_CLAUDE_ENTRYPOINT`，默认 `orzen`、“OrZen 额度修复”）；Claude Code 自己的界面以 `cli` 的名字计入。
- Claude Code 自带的跨会话发消息（列出本机其他会话、经收件端口互发）在 Host 启动的 Claude 上关掉：会话与探测用的进程都带 `CLAUDE_CODE_HARBOR_KITE=0`（`mcp.ts` 的 `SESSION_VARIABLES`）。2.1.318 实测：会话列表工具消失、不再建收件端口，给自己子代理续发的 SendMessage 照常可用。这套自带功能只看得到此刻在运行的其他 Claude 进程，名字也是 Claude 自己起的，容易发错对象，所以对话之间只经 OrZen 的工具（relay）。这是没写进文档的内部开关，升级 Claude Code 后要检查：带这个环境变量、以 `--input-format stream-json --output-format stream-json --verbose` 启动 `claude` 并发一条消息，初始化消息的 `tools` 里不应有 `ListAgents`，`/tmp/cc-socks/` 里不应出现它进程号的收件端口。
- 项目记忆：`memoryFolder(cwd)` 是 Claude Code 的 auto memory 文件夹（用户设置里的 `autoMemoryDirectory`，否则会话记录所在的项目文件夹里的 `memory/`），memory 扩展把它交给同一项目里其他 Agent 的对话。
- 探测：用一个永不产生消息的输入启动 `query()`，只读取初始化结果（版本、模型、斜杠命令），不向模型发请求。额度用同样的方式读取 `/usage` 的数据（5 小时、每周等窗口）；API Key 与云服务商登录没有额度窗口。

### Codex

- Host 启动用户自己的 Codex CLI 的 `codex app-server`（标准输入输出，每行一个 JSON），所有 Codex 对话共用这一个进程；通知与请求带线程编号，由驱动分发给对应的会话。登录、`~/.codex/config.toml`、模型提供方、技能与 MCP 都和终端一致。Host 关闭时结束这个进程，否则它继续占着线程，下一个进程无法续接（报 `already has an active writer`）。
- 新会话 `thread/start`，续接 `thread/resume`（`excludeTurns`）；说明作为 `developerInstructions`，MCP 服务作为这个线程的配置覆盖（`config`，键为 `mcp_servers.<名字>.url` 这样的点分路径；Codex 默认一分钟就结束 MCP 工具调用，受信任的服务放宽到一小时，委派的任务需要）。Codex 调用 MCP 工具前发出的表单请求（`mcpServer/elicitation/request`）若来自受信任的服务，直接接受。共用进程，所以环境变量不能按会话设置。开始一轮用 `turn/start`，带 Host 的用户条目编号 `clientUserMessageId`；插话用 `turn/steer`（`expectedTurnId`）；停止用 `turn/interrupt`。Codex 不把正在写的工具调用发出来，写完才出现条目，这时插话会中止模型的这次回复，写了一半的调用丢掉、模型从头重写（0.174.0 实测：200 行的文件写到 283 个 Token 时插话，被重写一遍）；所以这一轮里没有进行中的条目时（模型在看不见地写或想）来的插话先留在适配器里，下一个条目开始就送出，这一轮先结束的按下面被拒的消息处理；有条目在进行（输出文字、命令在跑）时照常立刻送。Codex 那一轮刚结束、Host 还没收到 `turn/completed` 时插进来的消息被拒（`no active turn to steer`），发消息的一方收到错误，消息没人回答（实测在回答写完后约 30 毫秒内）。适配器收到 `turn/completed` 时先等正在发的插话有了结果；被这样拒绝的，用 `turn/start` 再开一个 Codex 的一轮发出去，Host 的这一轮接着它，等它结束才结束。
- 权限模式：`default` 不覆盖，按 `config.toml`；`read-only`、`auto`、`full-access` 分别对应审批策略与沙盒 `on-request`/`read-only`、`on-request`/`workspace-write`、`never`/`danger-full-access`，在开始或续接线程时生效。模型与思考强度随下一次 `turn/start` 生效。
- 条目：`agentMessage` → `assistant`，`reasoning` 取摘要，`commandExecution` → `command`，`fileChange` → `file_change`，`webSearch` → `web`，`collabAgentToolCall` → `subagent`，`plan` → `plan`，`turn/plan/updated` → `todo`，`contextCompaction` → `compaction`，其余工具 → `tool`。编号前加线程编号。`spawnAgent` 的条目带 `taskName`：新线程的 `thread/started` 里 `thread.source.subAgent.thread_spawn.agent_path` 的最后一段（如 `/root/hook_inventory` 的 `hook_inventory`），是主 Agent 给子代理起的任务名；线程开始的通知晚于条目时随后补上。
- 快速模式：模型目录里名为 Fast 的服务档（`priority`，“2x speed, increased usage”，从套餐用量里扣得更快、不另外付费）报为模型的 `fast`；有快速档的模型每一轮都在 `turn/start` 带上 `serviceTier`（开为该档位，关为 `default`），Codex 把它记在线程设置里。Claude Code 也有快速模式，但只能用额外付费的用量（“Fast mode requires usage credits”），不接入。
- 用量：一轮内每次 `thread/tokenUsage/updated` 的 `last` 是一次模型请求，累加得到这一轮的用量，次数即请求次数。额度从 `account/rateLimits/read` 读取。
- App Server 的输出只在 LF 处分行：Node 的 `readline` 也会在 U+2028/U+2029 处断开，而它们可以出现在 JSON 字符串里。
- 失败：`codexErrorInfo` 为 `usageLimitExceeded` 或 `rateLimitExceeded` 时归为 `usage_limit`，重置时间取额度快照（`account/rateLimits/updated` 推送，没有时调用 `account/rateLimits/read`）中已用满的窗口里最晚的 `resetsAt`；`contextWindowExceeded` → `context_full`，`unauthorized` → `auth`，连接类 → `transport`，其余 → `provider`。
- 斜杠命令：`/compact` 用 `thread/compact/start`，`/review` 用 `review/start`（不带文字审查未提交的改动，带文字按要求审查），两者都在原线程上作为一轮运行；`/Skill 名` 把 Skill 作为输入（`{type: "skill", name, path}`）连同其后的文字发出。命令列表是这两个加上 `skills/list` 在工作目录下的 Skill。
- 单次生成：临时线程（`ephemeral`，只读、不审批）在临时目录里回答一次，之后 `thread/unsubscribe`。
- Codex 自带的子代理（协作功能开出的子线程）：从 `thread/started` 记下子线程属于哪个线程，子线程的审批、提问与“已了结”通知交给最上层线程的会话，出现在用户正在看的对话里。
- Codex 运行其他服务的工具前请求确认（同一个 `mcpServer/elicitation/request`，`_meta.codex_approval_kind` 为 `mcp_tool_call`；审批策略 `on-request` 时只读工具以外的都会问，`never` 不问）转成权限请求，和命令审批一样：允许、本会话允许（回答 `_meta.persist: session`，这个工具在线程结束前不再问）、拒绝。请求里没有工具名，Codex 在请求前一刻发出这次调用的 `item/started`，按服务与参数对上，请求显示为 `服务/工具` 与参数，并指向这一步。
- 其他 MCP 服务自己的表单请求转成提问：每个字段一个问题，开关与枚举变成选项；网址类请求显示链接，选“已完成”或“拒绝”。一个都不回答即拒绝。Host 自己的服务的请求直接接受。
- 请求：命令审批、文件修改审批、权限请求与 `request_user_input` 提问转成 Host 的请求；允许、本会话允许、拒绝分别回答 `accept`、`acceptForSession`、`decline`。Codex 自己了结的请求（`serverRequest/resolved`）从客户端撤下。不属于任何会话的线程的请求直接拒绝。
- 异步提问（`request_user_input_async`，用户的 Codex 指令要求优先用它）：Codex 不等回答，这一轮照常继续或结束，问题以一条带 `questions`（每个有 `title` 与 `options`）、`delivery: "async"` 的 `agentMessage` 到达，消息的编号是这次调用的 `call_…`。Host 把它转成提问请求（`asMessage: true`），消息本身不显示文字；回答作为用户的下一条消息发给 Codex（这一轮还在运行就插话，否则开新一轮），一个问题时只发所选的答案，多个问题时每行“问题：答案”。
- 压缩：`contextCompaction` 条目开始时就记为运行中的 `compaction`，完成时结束，所以压缩期间看得到。

### 对话的文件夹读不了

打开会话前先读一次对话的文件夹（`core/folder-access.ts`，各家 Agent 都经过这里），读不了就不启动 Agent，在对话里说明原因和去哪里允许。读的是对话自己的文件夹，不是外面的“文稿”：OrZen 自己新建的文件夹，“文稿”没有允许时也读得了（没有项目的对话用的就是），2026-12-13 的 0.1.13 先读“文稿”，把这些本来能用的对话也拦住了。“文稿”“桌面”“下载”里的用单独的程序（`/bin/ls`）去读，因为没人回答询问时读会一直等，在主机进程里等会占住 Node 仅有的四个文件线程。macOS 没允许时，各家自己的说法都看不懂（OpenCode 是 `uv_cwd`，Pi 只是“已退出”），Codex 和 Antigravity 会照常回答却读不到文件。

2026-12-13 在 macOS 26.6.2 的虚拟机里用一个小程序实测：在“文稿”里新建文件夹不需要权限，也不询问；第一次读才弹出询问，读的调用一直等到用户回答；在弹出的框里点允许马上生效；拒绝过、再改成允许的，正在运行的程序和它之后启动的子进程仍然读不了，整个 OrZen Host 重新启动后才行。所以没回答时（20 秒）提示去主机的屏幕上点允许，拒绝过的提示里写按 README 的命令重新启动主机（这样的人很少，不为它加按钮，2026-12-13 用户定）。系统设置里打开那个开关要密码，虚拟机里是直接改权限记录再重启权限服务测的。

提示里的名字和系统设置里的一致：App 自带的主机写“OrZen”，从源码目录装的写“OrZen Host”。App 刚换掉、主机还没重新启动时读不了的，提示说明主机会自动重新启动。

### ACP Agent

支持 [ACP](https://agentclientprotocol.com) 的 Agent 由启动命令配置，命令以各 Agent 的文档为准。用真实模型验证过的三个（`scripts/acp-e2e.ts` 全部通过）：

```json
[
  {"id": "deepseek", "name": "DeepSeek Harness", "command": "dsh", "args": ["--profile", "acp"],
   "env": {"DEEPSEEK_API_KEY": "<key>", "DEEPSEEK_BASE_URL": "https://api.example.com"}},
  {"id": "opencode", "name": "OpenCode", "command": "opencode", "args": ["acp"]},
  {"id": "claude-acp", "name": "Claude Agent ACP", "command": "node",
   "args": ["/path/to/claude-agent-acp/dist/index.js"], "env": {"CLAUDE_CODE_EXECUTABLE": "/Users/me/.local/bin/claude"}}
]
```

- DeepSeek Harness（`npm i -g @deepseek-ai/dsh`，验证时为预发布版 0.2.1-rc.2）：走 Anthropic 兼容接口，默认 `https://api.deepseek.com/anthropic`，`DEEPSEEK_BASE_URL` 可指向 new-api 网关（网关上的模型需支持 Anthropic 接口，如 `deepseek-v4-flash`）。它的正文在一轮结束时才一次发出，模型编号是 JSON（如 `["deepseek-official","deepseek-v4-flash"]`），没有声明插话，运行中发送的消息由 Host 排队。
- OpenCode（第 1 版 `npm i -g opencode-ai`，验证时为 1.19.3；第 2 版是另一个包 `@opencode/cli`，安装脚本在 `opencode.ai/v2/install`，2026-12-07 用 2.4.5 验证过检测、模型、额度和对话；检查更新时按已装的主版本查对应的包；第 2 版用自己的登录命令登录时，密钥存在它的数据库里而不是登录文件，读额度时两处都找）：模型来自它自己的配置（`~/.config/opencode/opencode.json`，或环境变量 `OPENCODE_CONFIG_CONTENT`），例如以 `@ai-sdk/openai-compatible` 接 new-api 网关。报告模型、`build`/`plan` 两种模式、命令与用量，不报告上下文用量，没有声明插话。
- 端到端脚本对只在结尾发出正文的 Agent，开始几秒后照样停止，检查停止时这一轮记为已停止。

- 每个对话启动一个 Agent 子进程，通过标准输入输出交换 JSON-RPC；环境变量取自登录 shell，再叠加配置与扩展给出的变量。Host 声明不提供文件读写与终端，Agent 自己读写文件、运行命令。
- 程序自己退出（`agents/acp/exit.ts`）：协议库只会说“ACP connection closed”，真正的原因在程序的错误输出里。打开会话时或一轮进行中退出，都等错误输出读完，取出错误那一句显示给用户；`flavor.exited` 把认得出的情况说成中文（OpenCode：配置文件格式不对或写错了哪一项、数据被更新的版本用过、后台服务退出）；什么也没说时写名字、版本和退出码。用户停止、Host 关闭时不算出错。错误输出先逐行清理再显示和写日志：去掉颜色、密钥，以及它引用的配置内容（OpenCode 1 会把读不了的配置文件整份打印出来）。App 只显示失败原因的第一行、最多 160 个字，所以原因写在一行里。
- 续接：Agent 支持 `resume` 时用 `session/resume`；只支持 `loadSession` 时用 `session/load`，它重放的历史 Host 已有，直接丢弃；都不支持时新开会话，并记录新的原生会话。
- 历史导入（`agents/acp/history.ts`）：Agent 在握手里同时声明 `sessionCapabilities.list` 和 `loadSession` 时，`status` 报告支持导入（`capabilities.import = true`）。列出会话用 `session/list` 读完分页、按更新时间倒序排好再截断，并自行按目录过滤、把百分号编码的目录路径还原；读取正文用 `session/load`（不传 MCP 服务）收集重放的 `user_message_chunk` 与各类条目，过同一套映射转成轮次，读完后按 `close` 能力关闭会话。连续导入复用同一个短生命周期的 ACP 进程，空闲 30 秒自动退出。ACP 没有归档概念，查归档返回空列表。
- MCP 服务随 `session/new`、`session/resume`、`session/load` 传入；HTTP 服务需要 Agent 声明 `mcpCapabilities.http`。
- 文字与思考片段没有结束标记：一段文字在工具调用、思考或这一轮结束时结束，以完整文字写入条目。工具按 ACP 的 `kind` 归类（`execute` → `command`，`read`/`search` → `search`，`edit`/`delete`/`move` → `file_change`，`fetch` → `web`），没有 `kind` 时按工具名归类。`plan` → `todo`，`usage_update` 是上下文用量，`current_mode_update` 是权限模式。一轮结束时 `usage` 记为当前模型的用量。
- 权限请求按 Agent 给出的选项回答：允许对应 `allow_once`，本会话允许对应 `allow_always`，拒绝对应 `reject_once`；停止这一轮时未回答的请求按 ACP 要求回复 `cancelled`。
- 插话：Agent 在 `initialize` 返回的 `_meta.steering.supported` 中声明支持时，Host 用扩展方法 `_session/steering` 把消息插入当前一轮（带 `idleBehavior: "promptRequired"`），并先结束正在输出的那段文字，插话之后的回答另起一个条目。没有声明的 Agent，运行中发送的消息由 Host 排队。
- 模型与思考强度通过会话配置项（类别 `model`、`thought_level`）修改；权限模式通过配置项 `mode` 或 `session/set_mode` 修改。模型、模式和命令来自最近一个会话的报告，存在数据目录的 `acp/<Agent>.json`，Host 重启后直接用，会话跑过后用新的报告覆盖；新报告里没有模型时（Antigravity 1.5.25 启动时连不上谷歌就报一个空的模型列表，同一个进程里不再补，2026-12-07），原来的模型和它们的思考强度保留，其他照常更新。还不知道任何模型时（新装的 Host，这个 Agent 在这台主机上从没跑过会话，或以前的 Host 存下了没有模型的报告），状态探测在 `initialize` 之后开一个会话读取模型和模式：每个 Host 进程只开一次，Agent 更新版本后可以再开一次，不带 OrZen 的 MCP 服务，工作目录是数据目录的 `acp/<Agent>-models`，读完随即关闭；Agent 能删除会话的（协议的 `session/delete`，或它自己的命令，如 OpenCode 的 `opencode session delete`）随即删除，不能删的（DeepSeek、Antigravity，2026-12-03）在这个文件夹里留一条空会话，不出现在导入列表里。2026-12-03 实测开这个会话 OpenCode 约 1 秒、DeepSeek 约 1.7 秒、Antigravity 约 2.8 秒。

### Antigravity

谷歌给第三方界面的正式入口是命令行的 ACP 服务 `agy acp`，所以它是 ACP 适配器上的一个内置 Agent（`agents/acp/antigravity.ts`），不另写适配器。

- 安装与登录：用户自己的 `agy`，官方脚本装在 `~/.local/bin`。Antigravity、OpenCode、DeepSeek 不论装没装都在 `agents.list` 里，没装时 `installed` 为假；Host 在没找到时最多每 30 秒再找一次（`agents/late.ts`），用户之后装上，不用重启 Host 就列出来，App 每 30 秒问一次，所以一分钟内出现在设置里。登录在终端运行一次 `agy`、浏览器里用个人谷歌账号登录；没登录时开对话报“没有登录”（`-32000`）。谷歌要求验证账号时，agy 只回答一行“⚠ Verification Required”，Host 把这一轮记为失败（`auth`），写明在终端运行 agy 点开“Verify your account”验证。
- 版本：它默认在后台替换自己，一周三到五版。Host 启动它时带 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，在 Mac 设置的“设备与连接”页手动更新：最新版本读官方安装脚本用的发布清单，更新运行 `agy update`。启动参数加 `--disable-telemetry`。
- 和通用 ACP 不同的四处（`agents/acp/flavor.ts` 列出各项，`session.ts` 按它处理）：
  - 插话：1.5.0 起，一轮运行中再发一条 `session/prompt` 就并入这一轮。Host 对它允许插话，这一轮的几条 prompt 都返回后才结束。
  - 提问：1.5.17 实测，它用自己的 `ask_question` 工具提问（`rawInput.questions`，每个有问题、选项和是否多选），发出后这一轮就结束，把问题和选项再写成一段文字，等用户的下一条消息作为回答。Host 把它转成“作为下一条消息回答”的提问（和 Codex 的异步提问相同），工具调用和那段文字都不显示，回答由 Host 作为下一条消息发给它。T3 Code 记录过的另一种做法（借用权限请求、编号以 `interaction_` 开头）也照样转成提问，按选项名回答。
  - Host 的工具（MCP）：它没有声明支持网络方式，但能用，所以对它照样传入。它会丢掉说明加参数超过约 1,280 字节的工具，所以“给其他对话发消息”“定时任务”“委派任务”的说明缩短到 1,150 字节以内（所有 Agent 共用）。
  - 对话说明：它不认标准的 `systemPrompt`，用握手里声明的扩展字段 `_meta.antigravity.systemPrompt.append`，新建和续接会话时都带上。
- 另外：它的步骤清单只以 `update_steps` 工具调用出现，转成任务清单，这个工具调用本身不显示；它只报告当前模型的思考档位，驱动按模型记下各自的档位（所有 ACP Agent 都这样）。
- 登录后实测（1.5.17）：模型 11 个（Gemini 4 Neon、Carbon、Argon、Hydrogen，三个 Gemini Pro 编排模型，Gemini 3.8 Flash，Claude Sonnet 4.6、Claude Opus 4.6 思考版，GPT-OSS 120B），思考强度低、中、高、额外，权限模式默认、接受编辑、自动、计划；新建会话约 1.9 秒；命令有目标、压缩、定时、浏览器、计划等。
- 权限实测（1.5.29，2026-12-14）：“逐项确认”改工作目录里外的文件、运行命令都先问；“自动接受修改”只有工作目录里的文件直接改，外面的文件和命令照样先问。两种方式下，系统临时目录（`$TMPDIR`）里的文件它都不问，所以试权限时项目不要放在那里，否则像是“逐项确认”没生效。
- 历史导入：1.5.19 在握手里声明 `sessionCapabilities.list`、`loadSession` 与 `close`，走通用 ACP 历史导入。列出会话时跳过 OrZen 读额度专用的 `acp/antigravity-quota` 和交接复述专用的 `acp/antigravity-summary` 目录，并还原路径里的百分号编码（如 `%20`）；重放 `ask_question` 时仍隐藏原工具调用、保留写出的问题正文，避免历史里少了提问内容。导入后用 `session/resume` 接着原会话继续。
- 额度：协议和命令行子命令不提供额度，它自己的 `/usage` 命令（别名 `/quota`）提供。Host 在自己数据目录下的空文件夹里运行官方 `agy -p /usage --output-format json`：这是它的无界面模式执行自己的命令，不发给模型、不耗额度、不留对话（输出里 `conversation_id` 为空、`num_turns` 和 Token 都是 0；1.5.19 与 1.5.23 实测，连读二十次额度不变），读 `command.data.groups` 里每组的 `buckets`：`window`（`weekly`、`5h`）、`remaining_fraction`、`reset_time`（没用过的窗口是 `1970-01-01T00:00:00Z`，当作没有刷新时间）（`agents/acp/antigravity-quota.ts`）。不需要 tmux，也不看界面，界面改版不影响。输出里没有账号，所以额度不带账号。谷歌的服务由命令行自己访问，Host 不取登录凭据、不调接口、不借用别的客户端身份。读一次约 4 秒，最多等 90 秒，每 10 分钟读一次（和 Claude Code 读额度相同），读失败或超时记日志、10 分钟后再试。读到的结果连同读取时间存在数据目录的 `acp/antigravity-limits.json`：读失败时、Host 重启后都先用它，所以圈不会消失。窗口有几个用几个：Starter 账号的 Gemini 组只有每周窗口，Claude 与 GPT 组有 5 小时和每周。Gemini 的窗口是账号的窗口（侧边栏的圈），Claude 与 GPT 那组以组名显示。以前的 Host 在这个文件夹里开过它的交互界面，留下的会话仍不列入导入。
- 其他主机：其他主机的 Host 不借用装了 agy 的主机来运行它。Claude Code 能在别的主机上用，是因为它有公开的选项关掉自带的文件与命令工具、换成那台主机经 OrZen 传来的工具；agy 的公开文档没有这种选项，照样跑会读写运行它的主机的文件，而不是发起对话的那台。
- 不支持的：后台唤醒（一轮结束后它自己继续的工作）、子代理详情（只能读它的私有数据库，Host 不读）；不用它的无界面模式生成标题或委派。回退、分出新对话和带上下文的旁问用它自己的分支（见 [branching.md](branching.md#agent-一侧)）。

与 T3 Code 接入方式的对照（只用谷歌认可的做法）：

| 项目 | T3 Code | OrZen | 一致 | 说明 |
| --- | --- | --- | --- | --- |
| 入口 | 官方命令行的 ACP 服务 `agy acp`，标准输入输出 | 同 | 是 | 谷歌 ACP 说明写明任何 ACP 客户端都可以这样启动 |
| 程序 | 自己下载官方版本或用用户装的 `agy` | 用户用官方脚本装的 `agy` | 是 | 都是谷歌签名的官方程序 |
| 启动参数 | `--gemini-dir` 指到自己的目录、`--app-data-dir` | `--disable-telemetry` | 是 | 都是官方说明列出的参数；OrZen 用用户自己的 `~/.gemini`，一台主机一个账号，不做隔离 |
| 自动更新 | 关闭，自己更新 | 关闭（`AGY_CLI_DISABLE_AUTO_UPDATE`），设置里运行 `agy update` | 是 | 版本号都读官方安装脚本用的发布清单 |
| 握手 | 以自己的名字（T3 Code） | 以自己的名字（OrZen） | 是 | 1.5.1 起对所有客户端开放全部模型，不冒充别的编辑器 |
| 登录 | 握手后用 `oauth-personal` 鉴权；没有凭据时运行 `agy acp --login` 贴验证码 | 用户在终端运行 `agy` 登录，ACP 沿用缓存的凭据；没登录时报错并说明 | 是 | 官方说明：“uses the credentials you cached with an interactive agy session” |
| 会话 | 新建、续接（`session/resume`，不重放） | 同 | 是 | |
| 插话 | 1.5.0 起运行中再发一条 prompt | 同 | 是 | 官方说明 Steering |
| 提问 | 权限请求里 `interaction_` 开头的转成提问 | 同；1.5.17 实际用 `ask_question` 工具并在聊天里写出问题，OrZen 把工具调用里的问题显示成提问卡片，回答作为下一条消息 | 是 | 官方说明：不支持表单的客户端“show the question in chat”，回答就是下一条消息 |
| 对话说明 | `_meta.antigravity.systemPrompt.append` | 同 | 是 | 握手里它自己声明支持 |
| 全局规则文件 | — | `~/.gemini/config/AGENTS.md`；它还读 `~/.gemini/AGENTS.md`、两处的 `GEMINI.md`，已有哪个就写哪个 | — | 官方说明 antigravity.google/docs/rules；`~/.gemini/GEMINI.md` 和 Gemini CLI 共用，所以不选它 |
| 客户端的工具（MCP） | 以网络地址传入（它没声明也能用） | 同 | 是 | |
| 步骤清单 | `update_steps` 工具调用转成计划 | 转成任务清单 | 是 | |
| 权限模式 | 自己的四种模式对照到它的模式；“完全放开”让会话停在默认、审批请求由 T3 代为批准 | 它的四种模式（名字换成中文）加 OrZen 的“完全放开”：会话停在默认，工具的审批请求由 OrZen 直接批准，提问仍交给用户；新对话默认用它，和 Claude Code、Codex 一样；一轮进行中切进或切出它，OrZen 代为批准这件事马上生效，会话自己的模式等这一轮结束再改（改失败记 `runner.settings.failed`） | 是 | 都通过协议的会话模式选项。官方参数 `--dangerously-skip-permissions` 也能跳过审批，但对整个进程生效，对话中途改回逐项确认要重启进程；1.5.17 实测两种做法下子代理的命令都马上执行（T3 记录过的子代理审批卡 60 秒没有出现），所以照 T3 |
| 额度 | 取出登录凭据，借谷歌客户端的标识调未公开的内部接口 | 官方命令行自己的 `/usage` 命令（无界面模式的 JSON 输出） | 否 | T3 的做法被指出有账号风险（问题单 #42308），OrZen 不用 |
| 子代理详情、失败原因、用量历史 | 读它的私有数据库 | 不读 | 否 | OrZen 不做 |
| 标题等小任务 | 临时会话 | 不用它（由其他 Agent 生成） | 否 | 官方不支持把无界面模式套进第三方应用 |

- 测试：`test/antigravity.test.ts` 用替身 `test/fake-agy.ts` 覆盖四处与验证、未登录；`ACP_AGENT=antigravity scripts/acp-e2e.ts` 用真实的 agy 跑写文件、调用 Host 工具、提问、插话、排队、停止、续接。

### OpenCode

装了 `opencode` 的主机列出 OpenCode（`agents/acp/opencode.ts`），走它自己的 ACP 服务（`opencode acp`），和编辑器接它的方式一样。模型从会话报来的选项读，用它官方的模型和它自己的设置（登录、提供方都在 OpenCode 里配）。它有两个模式：直接动手（build）、先出计划（plan，不修改文件）；另有 OrZen 自己的“完全放开”，会话在 build 里运行、它发来的权限请求一律允许，和 Antigravity 一样。历史导入走标准的 `session/list` 与 `session/load`，用和 Antigravity 相同的代码（`acp/history.ts`），导入后在原会话上 `session/resume` 接着做。启动时带 `OPENCODE_DISABLE_AUTOUPDATE=true`，在 Mac 设置的版本页用它自己的 `opencode upgrade` 更新到 npm 上的最新版。它的协议不收对话说明（握手里没有 `systemPrompt`）：OrZen 加的和用户追加的写进数据目录 `acp/instructions/opencode-<对话>.md`，启动时用 `OPENCODE_CONFIG_CONTENT` 的 `instructions` 指给它，它合并在用户自己的配置之上、加进系统提示。全局规则文件是 `~/.config/opencode/AGENTS.md`（有 `XDG_CONFIG_HOME` 时在那里）；这个文件不存在时它读 `~/.claude/CLAUDE.md`。

### DeepSeek

装了 `dsh`（DeepSeek Harness，DeepSeek 官方的编程 Harness，npm 包 `@deepseek-ai/dsh`）的主机列出 DeepSeek（`agents/acp/deepseek.ts`），走它自己的 ACP 配置档（`dsh --profile acp`）。用的是它官方的 DeepSeek 路线和官方模型名，只是地址指向用户自建的 XAPI：地址写在 `~/.dsh/profiles/acp/cordis.patch.yml` 的 `llm-deepseek` 条目（它不许把地址放进环境文件），密钥在 `~/.dsh/.env` 的 `DEEPSEEK_API_KEY`（权限 600）；两样都不在仓库里，Host 不经手。它没有模式，按自己的审批策略问；OrZen 的“完全放开”不选模式，直接允许它发来的请求（`fullAccess.native` 为空）。它把所有工具都报成 `other`，按工具名归成命令、读文件、改文件、搜索、网页，实时和导入一样。思考强度是它报的 off、low、high、max，上下文用量随每轮报来。它的协议也不收对话说明：写进 `acp/instructions/deepseek-<对话>.yml` 这个配置补丁，启动时 `--patch` 给它，设它系统提示的 `personaSuffix`（排在它自己的说明之后）；那段文字按模板解析，`{{名字}}` 必须是它的变量，所以连着的两个左花括号拆开。全局规则文件是 `$DSH_HOME/AGENTS.md`（默认 `~/.dsh`），它会话开始时读，之后再读 `~/.agents/AGENTS.md`。

它的 ACP 服务没有 `session/load`，历史直接读它自己存的会话文件（`deepseek-history.ts`）：`$DSH_HOME/sessions/<文件夹>/<编号>/session.v4.jsonl.zstd`，每行一条记录、每次写入一个 zstd 帧（Node 自带的解压只解第一帧，所以先按帧切开）。记录换成 ACP 的更新再走同一套映射，每一轮的时间、结束方式和模型取自它的轮次记录；子代理的会话不列。某个会话的日志版本不是 4、为空或解不开时，列表跳过它，其余照常；有会话、却一个都读不了时才报“会话格式变了”，首次引导和导入窗口显示“读取失败”。最后一次写入没写完、末尾的帧不完整时，读到它之前为止。读一个会话只按编号找它自己的文件夹。列表要解开每个日志，摘要按文件的大小和修改时间记在内存里，没变的不再解（300 个、每个 400 帧的会话，第一次约 2 秒，之后约 40 毫秒）。导入后用 `session/resume` 在原会话上接着做。

### 模型的选择

OpenCode 和 DeepSeek Harness 能接几百个模型，用户在 Mac 设置的 Harness 页里挑给 OrZen 用的几个（`core/model-choice.ts`）：勾选、备注名、顺序和默认。只存在这台主机的数据库里，一次保存由 Mac 写到装了这一家的各台主机。**两家程序的配置文件、登录和数据一概不改，启动它们时也不用参数或环境变量限制模型**：用户在终端或别的软件里照常用全部模型，OrZen 只决定自己列出哪些。

- `agents.list`（和扩展里的 `host.agents()`）给出的 `models` 就是筛好、改好名、排好序的，其余放在 `hiddenModels`：只更新主机，旧版 App 也只列勾选的；`hiddenModels` 只用来给正在用它们的对话、项目和默认值显示名字。有 `hiddenModels` 的列表 App 全部直接列出，不按“同一系列的旧版本”折叠。
- 发给程序的永远是它自己的模型编号。没勾选的模型照常能用：正用着它的对话、导入的对话都不改。
- 没保存过选择时一切照旧，新对话不指定模型。保存过之后新对话写入生效的默认：用户设的（还勾选着）→ 程序自己的默认（还勾选着）→ 勾选里的第一个。程序自己的默认从它新开的会话读（`AgentDriver.ownModel`）。
- 保存过之后程序新增的模型默认不勾选；全部勾选时 `shown` 存 `null`，新增的直接显示。某台主机上一个勾选的都没有时列出全部，免得没有模型可用。

### Pi

- 每个对话运行用户自己的 `pi --mode rpc`：登录、模型、设置、扩展与 Skill 和终端一致，会话存在 `~/.pi`。Host 生成会话编号，以 `--session-id` 新开或续接。模型写成 `provider/model`，用 `--model` 或 `set_model` 设置；思考强度是 Pi 的思考级别（`--thinking`、`set_thinking_level`）；说明文字用 `--append-system-prompt`。
- 后台命令：Pi 的 bash 工具没有默认超时，命令卡住时会话一直等，且模型常把 `timeout` 的秒写成毫秒（`600000` 是 7 天）。上游不改（[#1335](https://github.com/earendil-works/pi/issues/1335)），所以随会话加载 `agents/pi/extension/background-bash.ts`，保留 Pi 工具的其余部分（输出截断、环境变量、显示），只替换执行命令的部分（`background-commands.ts`，不依赖 Pi，有单独的测试）：
  - 命令运行满 120 秒转到后台继续，工具返回已有输出、编号、进程组和日志路径；以 `sleep` 开头的命令到时间结束。同一文件夹的同一条命令已在后台时拒绝再次启动。
  - 有插话进入运行中的一轮时（扩展收到 Pi 的 `input` 事件、`streamingBehavior` 为 `steer`），已跑 10 秒以上的前台命令立即转到后台，工具结果写明是因为有消息来了；前台的 `sleep` 直接结束，插话不用等命令跑完或等满 120 秒。实测插话后 1 秒回应。
  - 命令结束时告诉模型，但不另发消息打断它：模型还在工作时，附在它下一个工具结果后面（`tool_result`）；这一轮结束时还没送到的，等 2 秒收齐，合并成一条用 `pi.sendMessage({triggerTurn: true, deliverAs: 'followUp'})` 唤醒它（空闲时 RPC 发出 `agent_start`，适配器发 `turnStarted`）。模型工作时被信号结束的命令（通常是它自己 `kill` 的），只在有别的消息时一起说。每条通知单独发一条消息的话，会排在模型的回答之后，模型说完又被喂进一条，反复说“已经解决了”。扩展用状态 `orzen:background` 告诉适配器还有几个后台命令，对应 `backgroundWork`，有后台命令时 Host 不关闭空闲会话。合并的消息在对话里显示为一条提示，附在工具结果里的每条也各显示一条提示（`ctx.ui.notify`）。
  - 日志连续 10 分钟没有增长时唤醒模型查看，之后隔 20、40 分钟（第 10、30、70 分钟），多个命令合并一次。不判定是否卡死：实测卡在等待和在计算从 `ps` 能分开，死循环和长计算分不开，所以由模型看 CPU 时间、阻塞位置和代码后决定。连续 2 小时没有新输出、输出超过 5 GB 时结束命令并告诉模型；一直有输出的命令不限时长。
  - 后台命令等整个进程组都退出才算结束：外层 shell 退出、组里还有进程时，告诉模型剩下的进程和结束整个进程组的命令，命令仍算在后台运行，照常检查输出、到时间结束，组里的进程都退出后再报告结束。只看外层 shell 的话，模型用 `pkill -f 脚本名` 结束一条 `python3 - <<'PY'` 命令时只结束了 shell，python 留下来继续运行，不再受任何检查。
  - `timeout` 小于 10000 按秒，到时间结束命令（包括已转到后台的）；不小于 10000 按写错单位忽略并告诉模型。
  - 会话关闭、Pi 收到 SIGTERM 时结束后台命令，Pi 被 SIGKILL 时结束不了。Host 重启后命令不再运行，要跨重启用 `tmux` 或 `nohup`。
  - `prompt` 带 `streamingBehavior: 'followUp'`：Pi 刚好自己开始一轮时，不带会被拒绝。启动环境设 `PYTHONUNBUFFERED=1`，否则 Python 的输出在结束前看不到。
- 随会话加载桥接扩展 `agents/pi/extension/bridge.ts`（`-e`）：把会话的 MCP 服务注册给 Pi（`direct` 暴露，模型直接看到工具）；Pi 的 MCP 请求默认一分钟超时，Host 自己的服务放宽到一小时，委派的任务需要。Pi 自己从不询问权限；权限模式 `ask` 时，桥接扩展在命令、修改等非只读工具运行前弹出确认，RPC 模式把它转成 `extension_ui_request`，Host 再转成权限请求。Pi 没有提问工具，所以再随会话加载 `agents/pi/extension/question.ts`：工具名与参数和 Claude Code 的 `AskUserQuestion` 相同，App 照样只显示提问卡片、不显示工具行，换 Agent 时调用原样带过去；ask 模式下它不先确认。问题经标题为 `orzen:question` 的 `input` 对话框发出，问题列表写在 `placeholder`，Host 转成提问请求；回答作为对话框的值返回，选了选项是 `{answers}`（按问题文字，与 Claude Code 相同），直接打字回复是 `{message}`，工具把它们写成给模型的结果。解析问题与写回答的代码两者共用（`agents/questions.ts`）。其他扩展的对话框没有人回答，直接取消。扩展的 `notify`（如 RPC 方式下 `/mcp` 用它报告各个 MCP 服务的连接与工具数）记成对话里的一条提示；`setStatus` 写的是终端界面底部状态栏的条目，按键名存到对话的 `agentStatus`，App 显示在输入框下面；会话启动时发出的也收得到（会话建好之前先存下），会话结束时清除，因为它属于那个 Pi 进程。`setFooter` 在 RPC 方式下 Pi 本身就不处理。
- 桥接扩展还过滤不可能的用量（`agents/pi/extension/usage.ts`）：Pi 按上一条回复报的用量估算上下文，再用“窗口减去上下文”作为下一次请求的输出上限，最少给 1。中转服务可能给一条回复报出超过窗口的用量（例如窗口 104 万报了 880 万），之后每次请求的输出上限都是 1，模型只说出一个思考词就因长度停止；Pi 为重试会去掉这条截断的回复，于是虚高的那条一直是最后一条，这个对话之后每一轮都这样。现在回复结束时（`message_end`），若报的总量超过模型窗口，就改成没有用量（Pi 改按内容估算），原报数放在 `orzenImplausibleUsage`，Host 记日志 `pi.usage.implausible`（模型与报数）；已经存下这种回复的旧会话，每次请求前（`context`）同样处理。一轮的结果按它最后一条回复算：因输出上限停下（`length`）记为失败、类别 `truncated`，Pi 重试后答完的不算失败。
- 事件：助手消息按开始顺序编号，文字与思考按消息和内容序号命名；工具执行（`tool_execution_*`）按工具名归类；`agent_settled` 结束这一轮（`aborted` 为停止）。插话用 `steer`，停止用 `abort`。Pi 的运行已经结束（`agent_settled`）、Host 还没结束这一轮时插进来的消息留在 Pi 的队列里，要等下一条消息来才一起处理，混进别的一轮。适配器在结束这一轮之前，若这一轮有过插话，就用 `clear_queue` 取回还在队列里的，按原样（带图片）用 `prompt` 再发出去，这一轮接着它。
- 用量：每条助手消息带用量与费用，按 `provider/model` 累加，次数即请求次数。上下文用量在一轮结束后由 `get_session_stats` 读取，一轮中途压缩完成时也读一次。Pi 以文字报告失败，按内容归类（429、额度 → `usage_limit`，认证 → `auth`，上下文 → `context_full`，网络 → `transport`）。
- 探测：用不保存的会话读取可用模型与命令；没有登录任何模型时报告不可用。每个模型的思考强度按 Pi 自己的规则算出：没标 `reasoning` 的模型没有（Pi 只会“不思考”）；标了的，`thinkingLevelMap` 里设为 `null` 的级别不提供，`xhigh`、`max` 要显式映射才有；App 只列这些。上下文上限取模型的 `contextWindow`，自定义模型没写时 Pi 按 128000 算；自动压缩在上下文超过“上限减 `compaction.reserveTokens`（默认 16384）”时进行，保留最近 `compaction.keepRecentTokens`（默认 20000）不总结，两者在 `~/.pi/agent/settings.json` 或项目的 `.pi/settings.json` 里改，也能按模型分别设。
- 斜杠命令：`/compact` 用 RPC 的 `compact`，压缩结束（或 Pi 说明不压缩）即这一轮结束。`/reload`、`/mcp`、`/settings` 这些是 Pi 终端界面自己的命令，RPC 没有对应的命令，作为消息发过去只会被模型当成一句话；`/reload` 由桥接扩展注册的同名命令代替（扩展命令可以调用 `ctx.reload()`，RPC 模式支持），重新加载扩展、技能、提示模板、上下文文件和 MCP 服务，会话和历史不变；Host 把它单独发出（前面不带交接等附加的上下文，否则 Pi 认不出是命令），完成后记一条提示。交互界面里同名的扩展命令让位给内置命令，桥接扩展只随 Host 启动的 Pi 加载，不会和终端里的 `/reload` 冲突。其他命令（扩展命令、提示模板、Skill）作为消息发给 Pi，由它执行。命令列表在对话的工作目录下用不保存的会话读取。
- 单次生成：`pi -p --no-session --no-tools --no-extensions`，标准输入要关闭，否则打印模式会一直等待输入。
- `/compact` 在会话太短时 Pi 不压缩，这一轮正常结束并记一条提示说明原因。
- 压缩：`compaction_start` 时记一条运行中的 `compaction`，`compaction_end` 有结果为完成、被中止为已停止、出错为失败（带上原因）。

## 扩展

### aside

旁问，像 Claude Code 的 `/btw`：在对话旁边问一句，不进主对话。`aside.ask({conversationId, text, context?, requestId?})`：带上下文（默认）时把对话在最近结束且未回退的一轮分出，原生会话在那里分支，Agent 看得到之前的全部内容；`context: false` 或对话还没有结束的一轮时，在同一个文件夹新建空对话。两种都是原对话的子对话（`origin` 为 `{kind: "extension", name: "aside", role: "aside"}`），所以对话列表、搜索与通知不显示它，删除原对话时一起删除；返回与 `message.send` 相同，问题和这一轮一记下就返回，App 马上显示；原生会话的分支和打开在这之后，起不来算这一轮失败（2026-12-14 以前要等 Agent 打开会话才返回，Antigravity 约 2 秒，这段时间卡片是空的）。

权限完全沿用原对话，也可以改文件：原对话完全放开，旁问就不询问；原对话逐项确认，旁问也逐项确认。卡片上没有改权限的地方，所以原对话换了权限（用户换的，或 Agent 自己离开计划模式），旁问跟着换（对话记录里的 `followsPermission`）；用户把旁问在主区域打开、给它选过权限（在计划审批里选的也算）或换过 Agent 的，从此用自己的。跟随的权限不由各处分别传过去：写对话记录只有一个入口（`Writer.putConversation`），在同一次写入里从原对话算出；每一轮开始时，会话实际的权限和记录不同就先换好再发消息。原对话换成了另一家 Agent 时，旁问用自己那家会逐项询问的模式（各驱动的 `askingMode`）。正在运行的一轮和其他对话一样：能当场换的当场换，不能的下一轮生效。旁问和原对话可能同时改同一个文件，不提醒也不限制。这些是用户 2026-12-14 定的；在那之前旁问固定用只读或计划模式，那时问过的旁问保持原样。

追问直接向旁问对话 `message.send`。

### automation

- **额度重置后继续**：一轮因 `usage_limit` 失败、带着晚于失败时间的重置时间时，建一个任务，睡到重置时间后 30 秒，再以 automation 的身份发送“继续刚才被中断的工作。”。键为 `limit:<轮次>:<重置时间>`，同一轮、同一个重置时间只继续一次。
- **重启后继续**：一轮因 Host 重启中断时，建一个任务，10 秒后发送同样的消息。键为 `restart:<轮次>`；由“重启后继续”发出的那一轮再次被重启打断时不再继续，避免反复重启。
- 到期时再检查一次：对话仍存在、未归档、空闲，最后一轮仍是失败的那一轮，开关仍打开；否则不发送。
- 开关：默认值是扩展的设置（`resumeOnLimit`、`resumeOnRestart`，默认都打开，用 `extensions.configure` 修改）。等待中的任务随对话推送，客户端可以用 `task.cancel` 取消。
- **定时与循环**：`automation.schedule({conversationId | create, text, at?, everyMinutes?, times?, until?, label?})` 在 `at` 发送一条消息，之后每隔 `everyMinutes` 分钟再发，直到次数或截止时间用完；带 `create` 时第一次新建对话，之后都发到这个对话。对话正在运行时消息排队。Host 停机或 Mac 睡眠期间错过的时间不补发，从下一个时间点接着。`automation.schedules` 列出、`automation.unschedule` 取消。
- **稍后继续**：MCP 工具 `schedule_followup({minutes, text})` 让 Agent 在 1 分钟到 24 小时后给自己这个对话发一条消息，用来过一会儿检查构建、部署等。这个任务带 `followUp: true`，设下它的那一轮完成时记为 `continues: "follow_up"`。到期时对话还在运行（或在等回答）就先不发，每 15 秒再看一次，等对话空闲后发；那时已到期的提醒合并成一条，以“你约的提醒到时间时你还在工作，现在一并送达：”开头逐条列出。一轮被停止时，这个对话约的提醒一起取消。合并是为了不让一轮长工作里约下的多次提醒在结束后一条一条变成新的一轮，排在用户的消息前面。提醒也带 `quiet`：它开始的一轮和定时任务的一样安静结束，结果该用户看时 Agent 用 `notify_user`，工具说明写明了。工具返回提醒的编号；`schedule_list` 也列出提醒（写作 follow-up），事情提前做完时 `schedule_cancel({id})` 取消它。
- **Agent 自己的定时任务**（只由 Agent 设，App 没有入口）：MCP 工具 `schedule_add({text, times? | everyMinutes?, start?, days?, until?})`、`schedule_list`、`schedule_cancel({id})`，一开始就加载，只管调用方这个对话的定时。`times` 是每天的几个时刻（"HH:MM"，这台主机的本地时间，工具说明与结果写明时区），或者 `everyMinutes` 每隔多久（1 分钟到 7 天，`start` 是第一次："HH:MM" 或 ISO 时间，不写就是一个间隔之后）；`days` 是只在星期几（1 周一到 7 周日），`until` 是到哪天为止（"YYYY-MM-DD" 到那天结束，或 ISO 时间）。时间的计算在 `calendar.ts`，工具在 `agent-schedules.ts`。执行就是上面的定时发消息（任务表里的 `scheduled`，Host 重启后照样发；主机关着时错过的时刻回来后只发一次；上一次发的还在队列里没开始时这一次跳过），消息以 automation 的身份发出、正文显示为“定时消息”，发出时带 `quiet`：那一轮按别的对话发起的一轮安静结束（不推送、原来已读的保持已读），结果该用户看时 Agent 用 `notify_user`；权限请求、提问、失败照常通知。它不是 `followUp` 任务，所以对话在两次之间就是空闲，列表里不显示在后台继续或时钟，到点那一轮在跑时才显示在跑；内核的 `SendInput.quiet` 记在轮次上（`Turn.quiet`），一轮结束时据此判断；被重启或额度打断后的继续也带上它。
- **没有新内容**：定时消息和提醒开始的一轮（`ext.automation.reason` 为 `scheduled`），开始时告诉 Agent：没有新内容就调用 `nothing_new` 并结束，不要写一段说明；这一轮本来安静时还告诉它要给用户看的用 `notify_user`。MCP 工具 `nothing_new`（一开始就加载，没有参数）用内核的 `HostApi.quietTurn` 把正在运行的一轮记为安静，并在 `ext.automation` 记下 `nothingNew: true`；用户自己的一轮、子对话的一轮报错。别的对话发来消息的一轮里也能用：用 `HostApi.noAnswer` 在轮次上记下 `noAnswer`（它已经读到的位置），它最后读到的那条消息不送回答（见 [relay](#relay)）；用户也插过话时，回答仍给用户看。两端把这样的一轮整个收进“来自 定时消息”一行，连续几轮合成“来自 定时消息 · N 条”（[relayed-messages.md](relayed-messages.md)）。

### files

这台主机上的文件，只能访问个人目录（按真实路径判断，符号链接指向外面的也拒绝）。

- `files.folders({path?})`：个人目录内的文件夹，标出项目（有 `.git`、`package.json` 等），供客户端选择新对话的工作目录。起点是 `ORZEN_DEFAULT_CWD`；它在个人目录之外时（群晖的 `/volume1`）也可以访问，`files.list`、`files.read`、`files.search` 同样。
- `files.list({conversationId, path?})`：对话工作目录里的文件与文件夹（不含隐藏文件与符号链接），路径相对于工作目录；例如查看 Agent 放在 `outputs/` 里的成果。
- `files.read({conversationId, path, offset?})`：分块读取文件，每块最多 1 MiB，以 base64 返回，带名称、类型、总大小；`nextOffset` 为 `null` 时读完。`path` 可以是相对于工作目录的路径，也可以是 Agent 报告的绝对路径（例如生成的图片）。
- `files.write({conversationId, path, data, baseSha256?})`：整体替换一个已存在的文件（base64，不超过 4 MiB），先写临时文件再改名，权限不变；能访问的范围与 `files.read` 相同。给了 `baseSha256` 而文件已变时返回 `conflict`。返回 `{size, sha256}`。
- `files.keep({conversationId, path})`：把文件复制成对话的附件并返回 `attachment`，供播放器按地址读取；同一内容只存一份，单个不超过 200 MB。
- `files.icon({cwd, name?})`：项目文件夹里可能是项目自己标志的图，最可能的在前，最多 3 个（路径、类型、大小、修改时间），用户选定的 `.orzen/icon.svg` 排在它们之前，App 用 `files.read` 读取后画成单色图标。`name` 是 App 里给项目改的名字，以它命名的图和以文件夹名命名的一样算项目自己的。看 README 开头引用的图、以项目命名的图、名字带 logo/mark/icon/favicon 的图，三层以内；Xcode 的 `*.xcassets` 与 `*.appiconset`（以及 iconutil 用的 `*.iconset`）不算层数，每套 App 图标只取最大的一张，按 brand 文件夹加分，不透明的 App 图标也算；跳过依赖、构建、参考与研究、测试、截图等文件夹，其他产品与框架的标志（vite.svg、waffo-logo 这类以别的名字开头的）、草稿与截图、没有透明部分、名字也不带 logo/mark/icon 的 PNG（带的照样算，排在透明的后面）、过宽的横幅；用 `currentColor` 的 SVG 优先。个人目录与临时目录本身不算项目。结果保留 10 分钟。实现在 `src/extensions/files/icons.ts`。
- 工具 `set_project_icon({path})`：做图标由 Host 自带的 Skill `Host/skills/project-icon`（见 harness-config 一节）（App 里没有入口，在对话里用 `/` 命令或直接说）：看项目已有的图并问替换、优化还是仅生成，没装 `logo-design` 就自己装，出三个方案，选定后调用这个工具。工具先检查 SVG 用到的东西（要有约为正方形的 `viewBox`、有形状、不超过 200 KB，不能有文字、图片、渐变、裁剪、蒙版、滤镜、`<use>`、样式表：App 的 SVG 读取器画不出这些），再向所有连着的 App 推送 `checkIcon {id, svg}`，由 App 用画侧边栏的同一段代码（`LogoMark.judge`）试画，回 `files.iconChecked {id, drawn, mask?, reason?}`，取最先回答的（显示不出来要告诉 Agent，由它问用户要不要改，例如带满幅底板的图标，图形离边缘太近会被当成边框去掉，只剩实心方块）。画不出就不设置，把原因交给 Agent；画得出就放到项目的 `.orzen/icon.svg`，把 App 画出的标志存为 `.orzen/icon-mark.png`（白色是标志）并告诉 Agent 路径；10 秒内没有 App 回答就照常设置并说明没有检查。之后清掉 `files.icon` 的缓存并推送 `iconChanged {cwd}`，各设备立即换上新图标。`files.icon` 永远把 `.orzen/icon.svg` 排第一。候选稿放在 `.orzen/icon-drafts/`，隐藏文件夹不参与查找。
- `files.search({conversationId | cwd, query, limit?})`：项目里名字或路径与 `query` 相符的文件与文件夹（输入框里 `@` 之后的文字），最相符的在前：名字开头相符、名字包含、路径包含、字母按顺序出现；同一档里浅的、短的在前；`query` 为空时列出顶层，文件夹在前。git 仓库按 `git ls-files` 列出（包括未跟踪的，不含忽略的），其他文件夹跳过隐藏、依赖与构建文件夹，最多五万项；列表保留 10 秒，连续输入不重复读取。实现在 `src/extensions/files/search.ts`。

### media

告诉 Agent 怎样显示文件，一轮结束时把回答显示的文件和工具返回的媒体存成附件，写进条目的 `data.media`；详见 [rich-media.md](rich-media.md)。

### ucu

把 UCU（用户自己的 Mac 后台操作工具）里等用户处理的事显示到对话里。UCU 是独立的 App，两边互不依赖：这个扩展运行 `~/.local/bin/ucu requests --env ORZEN_CONVERSATION_ID`（接口见 UCU 自己的文档），程序不存在时保持空闲，不报错、不提示，也不建任何对话；只有这台 Mac 装好的 Host（数据目录是默认的那个）才接真实的 UCU，为测试另起、用自己数据目录的 Host 不接。回答主机自己的请求时，日志记一条 `machine.answered`：哪台设备、哪个按钮、带没带密码，不记密码本身；删掉 `extensions/ucu`，其余部分不受影响。不给智能体注册工具，也不写进给智能体的说明。

- **放在哪里：** `origin.env` 里有这台 Host 的对话编号，就用授权卡片放进那个对话。认不出对话的，作为主机自己的请求（上面的“主机自己的请求”）：出现在用户正在看的对话的输入框上方，标主机的图标和名字，处理完收起，不写进任何对话；Webhook 照常发出。系统框（授权框、触控 ID 框、隐私权限框）可能挂在别的桌面上没人发现；UCU 自己的确认框虽然在 Mac 屏幕顶端，用户可能不在电脑前（2026-12-17 用户定，原来不转出；在终端里跑的 Agent，或别的原因认不出对话时都是这样）。按规则自动填入密码（`request.auto`）认不出对话时只发一条通知。
- **状态：** 什么还开着由 UCU 决定，扩展不保存。重新运行时按 `snapshot` 核对，Host 重启后再发一遍；别处答了（`request.closed`）就撤回卡片；`request.updated` 用新卡片替换旧的。
- **叫醒：** `callWaiting` 为 false 时，发起的调用已经返回，扩展给那个对话发一条消息说明结果（用户对“……”选择了“……”），不提这条路是怎么来的。到期的、用户停止的那一轮不叫醒。
- **密码：** 按钮带 `password` 时，App 要密码，回答经 Host 交给 UCU，不记进对话，也不写日志。局域网路线不加密。
- **始终允许：** 是 UCU 的按钮，和别的按钮一样回答，之后 UCU 自动填入并发 `request.auto`，扩展写进对话并通知。

对话编号由内核放进每个 Agent 进程的环境变量 `ORZEN_CONVERSATION_ID`（`CONVERSATION_VARIABLE`），不是专门给 UCU 的：Claude Code、Pi、ACP 放在进程环境里，Codex 共用一个 App Server，所以放进每个线程的 `shell_environment_policy.set`（给命令）和这个线程每个 MCP 服务的 `env`（OrZen 自己的，和 Codex 配置里的，例如 UCU）。`shell_environment_policy` 不到 MCP 服务：2026-12-17 朋友在 Codex 里用 UCU，UCU 的授权请求认不出对话、没有推到手机，本机 Codex 启动的 UCU 进程链里确实都没有编号（Claude Code 的都有）；改后用真实的 Codex 0.178 和一个记下环境的假 MCP 服务实测，拿到了对话编号。用真实的 Claude Code、Codex 和 Pi 对话实测过，命令都拿到正确的编号。Host 的主令牌不传给 Agent 进程。

测试用的假 `ucu requests` 是 `Host/test/fake-ucu.mjs`：在数据目录的 `extensions/ucu.ts` 里用它的路径调用 `ucu({ command })`，就替换内置的 ucu（不会碰到真实的 UCU）。

### webhooks

推送服务的地址来自身份设置的 `ORZEN_PUSH_HOST`，没有设置项。事件只发给告诉过推送密钥的设备：设备每次连上时调用 `webhooks.follow {key}`（只有凭设备证书换来令牌的设备能调用，`key` 是 64 位十六进制），扩展按设备记下；设备被撤销时马上发一个不带它的事件，之后不再带它；没有这样的设备时什么都不发，也不注册。第一次要发时向推送服务的 `POST /v1/hosts` 注册，拿到编号和签名用的 secret，存在扩展的状态里（`registration`，地址改了就重新注册）。一轮结束、出现待回答的请求、扩展的通知时，以及那个数变了而没有事件说过时（等 2 秒，类型 `attention`，不带对话），建一个发送任务，POST 到 `<地址>/v1/events` 的 JSON：事件编号、类型、时间、主机（编号、名称）、对话（编号、上层对话 `parentId`、标题、Agent、预览前 300 字、`continues`、通知设置 `notifications`，默认为 `null`）、项目（文件夹 `path` 与 App 里显示的名字 `name`，聊天为 `null`）、这台主机等你处理或未读的对话数 `attention`、上一个事件之后结束的请求编号 `closed`（没有时不带）、轮次（编号、状态、失败、是否安静 `quiet`、Agent 用 `notify_user` 给的原因 `alert`；额度用完的，加上主机是否排上了恢复后自动继续 `resumes`，在各扩展都听到这一轮结束之后再看，所以这一种晚一拍发）或请求（编号、种类、摘要、转自哪个子对话 `from`，以及 Agent 的权限请求能怎么答 `decisions`：`allow`、可以时 `allowForSession`、`deny`，其他请求为空），以及要通知的设备的推送密钥 `devices`。请求头 `X-OrZen-Host` 为注册得到的编号，`X-OrZen-Timestamp` 为秒级时间戳，`X-OrZen-Signature` 为 `sha256=` 加上以 secret 对“时间戳.请求体”计算的 HMAC-SHA256。网络错误与 5xx 按 5 秒、30 秒、2 分钟、10 分钟、1 小时重试，Host 重启也不会丢。

### handoff

对话换 Agent 或原生会话没有看过之前的内容时，把缺少的部分交给它。支持写入历史的 Agent（Claude Code、Codex、Pi、DeepSeek、OpenCode，能力 `history`）在会话打开前写进去；其他 Agent（Antigravity），或写入失败、设置里关掉（`replay`）、借给别的主机的会话，用文字交接。两种交接用同一条上限（下面的写入规则），每条记录与工具输出也按写入时的放宽。来回切换时每个原生会话只补自己没看过的部分（`seenPosition`）。

写入（`handoff/replay.ts`，`sessionOpen` 钩子）：缺少的部分从最新的往前，不超过距离压缩阈值剩余空间的一半（`driver.contextLimit`，减去这个原生会话已用的），也不超过 `replayTokens`（默认 200,000），至少 4,000；这样写入本身不会引发压缩，还留出同样多的空间工作。全部放得下就全部写入；放不下时七成留给原样写入，其余给摘要和文字。按原来的样子写：用户消息、回答、工具调用与结果（单个输出不超过 `replayOutput`，默认 20,000 字符，保留头尾）。放不下的旧内容，用其中最后一次压缩的摘要代替（剩下的空间不够 500 Token 就不用），压缩之后到写入范围之前的部分写成一段文字（占剩下的空间）。开头与每换一个 Agent 有一条说明：这些是记录不是请求，调用是谁做的，修改文件前重新读取。这些说明、摘要的标题都算在上限之内。隐藏思考不跨 Agent。常见的凭据（`Bearer`、`sk-`、GitHub 令牌）换成 `[redacted]`，文字交接也一样。

- 原生会话给了却没被读到的消息（`unread`，目前只有 Claude Code 会说明）夹在它看过的内容中间，`seenPosition` 分不出来，所以单独记。缺的只有这些消息时，不写进历史（历史的说明是“只是记录”，会被当成不用管），而是整条随下一条消息用文字带上，写明发件人；`/compact` 单独发，留给它后面那条。
- 内核只负责转交：扩展从钩子返回 `history: {entries, through}`，内核把 `entries` 交给 `driver.open`（`OpenSessionOptions.history`），适配器写好后发 `historyWritten`，内核才把 `seenPosition` 推进到 `through`。没写成时不推进，下面的文字交接自然接手。
- Codex：官方的 `thread/inject_items`，会话打开之后写入。Claude Code：追加到会话记录，接在主线最后一条之后；还没有会话时新建记录再续接。Pi：追加到会话文件，并补一条 `model_change` 留在原来的模型上。DeepSeek（`acp/deepseek-replay.ts`）：在会话记录 `session.v4.jsonl.zstd` 后面追加一帧，按它自己写一轮的样子（每条用户消息开一轮，每个回答、工具调用一步，序号接着最后一条，模型看的消息标 `surfaceOp: "append"`，工具结果指向它的调用）；只在拿到它自己的写锁（对 `session.lock` 的非阻塞 `flock`，Node 做不到，由 perl 持有；它运行期间一直持有，实测）、存储是它默认的压缩格式和目录（`dsh --dump-config`）、记录完整（最后一帧写完、没有空行、序号连续、第一条模型看的消息是系统提示词、没有未结束的轮次、步骤或压缩）时才写，写到一半失败截回原来的长度，有一条不满足就走文字交接；新会话的头单独一帧，第一条必须是系统提示词，所以先放一条占位的，它下一轮换成自己的（0.3.0-rc.4 实测，系统提示词排在别的消息后面它就拒绝读这份记录）。OpenCode（`acp/opencode-replay.ts`）：用它自己的 `session export` 与 `session import`，原有内容加上历史导入成一个新会话（导入不能往已有会话里加），每条消息换成它格式的新编号；旧会话不删也不改（删除会连带子会话、正在跑的回答和撤销位置），新会话读回来每条编号与顺序都对上、进程用它启动成功后，对话才改用新会话，有一步失败就照旧用旧会话、走文字交接。这几家的进程只在启动时读，所以写在 `driver.open` 启动进程之前（换 Agent 时运行器已经关掉了原来的进程）。Claude Code、DeepSeek 的记录格式不是公开承诺的接口，写入失败时退回文字。Antigravity 1.6.1 写不进去：官方接口只有新建、打开并回放、续接、分叉、列出、关闭会话，本机存储是不公开格式的数据库。
- 上下文上限与压缩阈值（`driver.contextLimit(model, cwd)`）都从 Harness 自己的设置读取，以后按模型调整阈值不用改这里：Pi 是模型的 `contextWindow`（没写时 128,000）减 `reserveTokens`，`compaction.modelOverrides` 里这个模型的优先，项目的 `.pi/settings.json` 优先于用户的，`compaction.enabled` 为假时没有阈值；Codex 取 `config/read` 的 `model_context_window`、`model_auto_compact_token_limit`，没设时用它获取的模型目录（`models_cache.json`）：窗口按 `effective_context_window_percent` 折算（`gpt-6.1-sol` 50 万 × 95% = 47.5 万，与运行中的线程报告的一致），阈值默认按窗口的 90% 估算；Claude Code 用不发消息的进程问 `getContextUsage`（`autoCompactThreshold`）；DeepSeek、OpenCode、Antigravity 每轮在 ACP 的 `usage_update` 里报模型的窗口（`size`），适配器按模型记下（存在 `acp/<agent>.json`），以窗口当阈值，在这台主机上跑过一轮之前读不到（2026-12-21：DeepSeek 100 万，OpenCode 免费模型 20 万，Antigravity 1,048,576）。读不到时按 10 万估算。写入的条目用量记为 0，Pi 算上下文时会跳过，改用估算，所以它判断压缩的依据不受影响。
- 压缩摘要（`driver.compactionSummary`，存在对话的扩展状态里复用）：Claude Code 取记录里 `isCompactSummary` 的正文，去掉它给自己的“不用询问就继续”和记录路径；Pi 取 `compaction` 条目的 `summary`；Codex 的压缩结果是加密的，用临时分叉（`thread/fork` 的 `ephemeral`，不保存，原会话不变）让模型写一份；Antigravity 不通知压缩（能力 `silentCompaction`），交接时旧的部分放不下就用 `session/fork` 分到内部目录 `acp/antigravity-summary`（设询问模式、拒绝全部工具权限、低思考档位、不传 MCP），让它把上下文复述一遍，原会话不变，副本不列入导入，用过子代理不能分支时照旧回退到截短文字。复述只用这一轮交接剩余时限减去新会话打开预留后的时间，超时或失败在后台清理并按同一键记下跳过，当轮和重试都直接退回截短文字交接。原生会话里在这次压缩之后有已回退轮次的，不用它的摘要。
- 回退：Claude Code 与 Codex 分到保留的最后一轮，Pi 分支时把紧接在被丢弃一轮之前的写入一起去掉（条目带 `orzenHistory` 标记），剩下的再写一次。
- 用真实 Agent 与现造的对话验证（`scripts/replay-e2e.ts`），问题里不含答案：首次接手、切回、双方压缩后切换、回退、带签名思考、图片、约 7 万 Token 的历史、Pi 按模型设的低阈值。DeepSeek、OpenCode、Antigravity 用 `scripts/acp-replay-e2e.ts`：八万多字的对话分别切过去，不省略、不压缩、跨一次工具调用接着做，切回只补离开期间的部分；DeepSeek、OpenCode 的会话放在临时目录。Claude Code 续接时跟的是记录里主线最后一条带编号的条目（可能是系统条目），接在更早的条目后面会成为被忽略的分支。

文字交接：一轮开始时（`turnStart` 钩子），如果这一轮的原生会话没有看过之前的某些内容（对话换了 Agent，或 Agent 的会话无法续接而新开），把这些内容整理成一段上下文放在消息前面：用户与其他 Agent 的消息、回答、命令与输出摘要、改动的文件、读取与搜索、子代理、待办、失败，各带上是哪个 Agent 做的。从最新的往前取，总长按写入的上限（一个 Token 算一个字，开头的说明也算在内）；第一条放不下的保留头尾截短到剩下的空间（不够 500 字才省略），更早的写明省略了几条。一轮的提示只装得下一定字节数的 Agent（`AgentCapabilities.promptBytes`）还要给这条消息留出位置：Antigravity 1.6.1 超过约 20 万字节就从末尾截掉，用户的消息被截掉后它什么也不答（按字节，不按 Token）：这条消息完整放进去，摘要和记录按剩下的字节取（一个字最多算 3 字节）。最后组装提示时（`acp/session.ts` 的 `fitted`）再按实际字节核对一次，其他扩展加的文字、附件说明也算在内，超出就从最长的一段中间截短；消息和附件本身就超过时这一轮报错，不交给它截断。交进去的用户消息带的附件（最新的至多 6 个）随这一轮的消息一起给它，像用户重新附上一样：图片它看得到，其他文件它按路径读取；文字里注明每条消息带了哪些附件。对话里记一条 `x.handoff.context`（含 `attachments` 个数）。同一个 Agent 接着做时没有新内容，不交接。换模型不需要交接，原生会话照常续接。没交接进去的较早内容，Agent 用 MCP 工具 `conversation_history({before?, limit?})` 按位置往前读。

### delegate

让 Agent 把任务交给这台主机上任意的 Agent 与模型，例如 Codex 交给 Claude、Claude 交给 Pi 上的 DeepSeek。MCP 工具：

- `delegate_agents`：可用的 Agent 与模型。
- `delegate_task({prompt, agent?, model?, effort?, title?, wait?, timeoutSeconds?})`：建立子对话（`parentId` 为调用方，来源 `delegate`、角色 `subagent`，同一个文件夹），以调用方 Agent 的身份发出任务。子对话的标题是 `title`，没给时是任务的第一行；Host 启动时，之前委派、标题还是任务第一行的子对话改用它的 `title`，有人改过的标题不动。默认等子对话这一轮结束，把它最后的回答作为工具结果返回；`wait: false` 时立即返回。等待超过时限（默认 20 分钟）返回“仍在运行”。调用方发出的一轮结束时，如果没有工具调用拿到结果（`wait: false`、等待超过时限、调用被客户端断开），结果以子对话 Agent 的身份排进父对话：`[subagent "<标题>"] The task in conversation <编号> finished.` 加上回答，父对话随之开始新的一轮；被停止的一轮不发。
- `worktree: true`：子对话在调用方所在 git 仓库的新 worktree（`.orzen/worktrees/<编号>`，加入 `.git/info/exclude`）与新分支 `orzen/<编号>` 上工作，并行的子代理不会改同一份文件；结果里附上分支名，调用方合并后用 `delegate_cleanup` 删除 worktree（分支保留）。
- `delegate_result`、`delegate_send`（以调用方身份追问，并等回答；运行中的消息在两步之间送达，所以送不进卡在一步里的任务）、`delegate_list`。
- `delegate_inspect({conversationId, limit?})`：不等待，返回任务的状态、正在运行的步骤与时长、多久没有新记录、是否有后台命令、有几个待回答的请求、最近的记录。读 Host 的记录，所有 Agent 都一样。
- `delegate_stop({conversationId})`：结束任务的这一轮、它的后台命令和它下面的任务。对话和上下文留着，`delegate_send` 让它接着做。只能停自己派出的任务。

任务完成指这一轮结束且没有命令留在后台（`continues` 为 `background`）：留在后台时，等待继续，等待超时后回答“仍在运行”和当前状态；它因命令结束或检查而自己开始的几轮不上报，最后没有后台工作的那一轮才是结果，交给还在等待的调用，否则作为消息发给父对话。后台工作没有下一轮就结束了（会话关闭、Host 重启，事件 `backgroundEnded`、`recovered`），父对话会收到说明和上一个回答；重启后会自动续接的不算结束，等续接的那一轮；没有续接时由 `turnAbandoned` 告诉父对话没有完成。等待期间用户直接在子代理里另问的问题，不算任务的结果。这期间任务显示为运行中（`delegate.tree`、`delegate_list`、卡片），不能合并和清理 worktree。只有 `wakeup` 不算没做完。

停止子代理（`turn.interrupt`、`delegate.stop`、`delegate_stop`）时，它的后台命令一起结束，做法是关闭它的会话，下一条消息用原生会话继续。顶层对话的停止不影响后台命令，它们可能属于更早的一轮。

运行中的任务 `quietMinutes`（默认 30）分钟没有新记录，父对话的 Agent 收到一次提醒，提示用 `delegate_inspect` 查看。在等回答或在等它自己的子任务时不提醒，用户从 App 派出的任务不提醒。

子对话是普通对话，可以打开查看、插话、停止；它的请求同时显示在最上层的对话里，在那里就能回答。父对话里有一条 `x.delegate.task`，随子对话每一轮结束更新状态与结果。子对话会话打开时加上“你是子代理、最后给出完整结果”的说明。同一个 Agent 的子对话继承父对话的权限模式，不比父对话放得更宽；其他 Agent 的权限模式无法对应，用它自己的默认值。子代理再委派最多 3 层。

给 App 用的方法见 [subagents.md](subagents.md)：`delegate.tree`、`delegate.start`（用户发起，可选把结果交给上层 Agent）、`delegate.stop`、`delegate.merge`、`delegate.cleanup`。

### chats

没有项目的聊天各有自己的文件夹（聊天根目录下）。会话打开时告诉 Agent 怎样用它；聊天移到项目后，文件夹空了就删除，还有文件就放进项目的 `OrZen Chats/`。

### moves

对话移到别的项目，在这台主机上或另一台主机上（[cross-machine-conversations.md](cross-machine-conversations.md)）。

- `move_to_project({folder, next, machine?})`：Agent 把自己所在的对话移到另一个项目，用户想从这里开始或接着做一个项目时用；聊天和项目里的对话都可以，子对话不行。`folder` 是 `~/Documents` 下的名字或完整路径（在 `machine` 那台主机上解释），不存在就建；不能是聊天目录，也不能是现在的文件夹。对话运行时不能移动，所以这时只记下目标，这一轮完成后才移动，再把 `next` 作为新的一轮发出，前面加一句从哪里移到了哪里；Agent 在新文件夹里的新会话接着做。排在队列里的消息先运行，它那一轮结束后再移动。用户停止这一轮时取消，为它新建的空文件夹删除；移动失败时发一条消息说明，对话留在原处。项目里的对话移走时，原项目的文件不动。
- 同一台主机：`conversation.move`，历史和原生会话跟着过去。
- 另一台主机（`machine`，或 App 调用的 `moves.transfer({conversationId, machine, cwd, agent?})`，`machine` 是对方 Host 的编号）：对话、子对话、各轮、条目按原编号过去（`exportConversation`；运行中、等回答、有排队消息、有后台工作、有定时任务或团队成员时拒绝），对方逐页取记录（`moves.records`），附件和聊天文件夹里的文件一次 1 MB 地取（`moves.piece`），聊天的文件放进目标项目的 `OrZen Chats/`。对方用同一个 Agent（没有时用 `agent` 指定），没有原生会话，第一轮由 handoff 写入历史。从导出起，发给这个对话和它的子对话的消息一律拒绝（“这个对话正在移到别的主机”），否则这段时间进来的消息会随原对话删掉；对方写好后，这边在对话的锁里先核对导出后没有新的轮次和条目，再删除原对话（`settleExport`），推给 App `moves.transferred {conversationId, machine, cwd}`；失败时对方删掉写了一半的，原对话不动、重新接收消息。聊天文件夹列不全（读不了的子文件夹、指向文件夹的链接）时不移动，否则没列上的文件会在这边被删掉；指向文件的链接按那个文件过去。对方写完每个文件都核对发送方给的大小，不一致（途中被改）就让移动失败。对话的 `transferred` 记着从哪台主机、哪个文件夹搬来。

### relay

对话之间协作，体验在各 Harness 上相同：一个对话的 Agent 给其他对话发消息（同一项目或别的项目，任何 Agent，这台主机或另一台），按名字找到对方；一个项目里的对话就是它的团队：各自有角色，一个协调，共用任务板，一次一个对话发版。对方不是子对话：`parentId` 为空，留在自己项目的列表里，用户可以照常打开和继续。代码按职责分在 `relay/` 的几个文件：`directory.ts` 找对话与列表，`messaging.ts` 发消息与回答，`held.ts` 留到一轮结束再一起发的话，`team.ts` 角色、任务板、发版与接班，`overview.ts` 整理团队，`proposals.ts` 建议新开的卡片，`worktrees.ts` 对话自己的工作树，`parties.ts` 两端互相告知的内容。

每个最上层对话的会话打开时都收到同一段说明：自己的编号与项目（有角色时连同角色）；对话之间只经 OrZen 的工具；和主线无关的事（另一个分支的问题、项目另一块的问题）先找负责的对话发过去并告诉用户，没有就用卡片建议新开；新对话默认用当前对话的 Agent、模型与思考强度，不问用户、不复述；正忙时收到消息先用 `conversation_reply` 回答；做完任务先验证、合并回主线、关掉工作树再标完成。

- `project_conversations({query?, agents?})`（一开始就加载）：`this` 是调用方；`agents: true` 时只返回这台主机能新开对话的 Agent、模型与思考强度，平时不附（比列表本身还长，进了上下文每次调用都要重读）；`projects` 是这台主机与连着的其他主机的项目，调用方的项目排在最前、列全部未归档的对话，其中三天没用过的只给名字和编号（调用方自己、协调和正在运行的除外）；其他项目只给名字、主机、协调是谁、对话数（`count`）和正在运行的数（`running`）。列表进了上下文每次调用都要重读：2026-12-13 一次返回约 7.4 万字，本项目只占 1.2 万。带 `query` 时列出各项目里匹配的对话，每个项目前 8 个给全，其余只给名字和编号。没列出的照样能按名字或编号发消息。给全的对话带名字与改过的旧名字、角色与是否协调、Agent、模型、思考强度、状态、上下文用了多少、它的工作树（路径、分支、是否已合并到主线）、最后活动时间；项目在发版时带发布状态。`query` 匹配项目名、路径、对话名字与旧名字、角色与职责。只列有过未归档项目对话的文件夹。
- `conversation_send({text, to?, project?, machine?, title?, role?, agent?, model?, effort?, notice?, files?})`（一开始就加载）：`notice` 表示只是告知，对方的回答不送回。另一台主机早于 0.1.12 时不认识它、照常回答，这边按编号开头的 `notice:` 认出来，不送进对话。`to` 是对方的名字、旧名字或编号（旧参数 `conversationId` 仍可用）。按名字找时先找调用方的项目，再找其他项目：现在的名字、旧名字、名字里含这几个字且只有一个的；未归档的优先；重名时列出候选让它给编号；用旧名字找到时告诉它现在叫什么。给 `project` 就在那里新开对话（可以是还没有的文件夹：`~/Documents` 下的名字或完整路径，在 `machine` 那台主机上解释，不存在就建，对话没开始时删掉；不能是聊天目录），带 `title` 与 `role`；没指定的设置和调用方相同：Agent，同一个 Agent 时模型、思考强度与权限模式，换了 Agent 就用那边的默认。不能指向子对话和调用方自己。立即返回，对方正在运行时消息直接进入这一轮，和用户在运行中插话一样（Agent 不支持插话时才排在这一轮之后）。
- `conversation_reply({text, to?, files?})`（一开始就加载）：回答这一轮收到的消息，回答以对方的身份立即发给发送方（发送方正在运行就进入那一轮）。回答时记下对话当时最后一项的位置；这一轮结束时，这之后有干活的步骤（命令、改文件、搜索、网页、子代理、工具、计划、清单、请求，回答工具本身不算），发送方再收到整轮的最后回答，否则不再重复送。可以对同一个发送方再回答。工具说明和会话说明要求不要只为了说“收到”调用它。这一轮有几个发送方时用 `to` 指定。另一台主机上的发送方同样经主机连接收到。
- **没有要回的**：每次回答都叫醒对方、让它把整个上下文重读一遍（2026-12 一周 694 条自动送回的回答里 187 条不到 120 字）。默认送回；收到消息的 Agent 自己判断没有对方需要的内容时调用 `nothing_new`，这一轮的回答就不送。程序不按长短或内容猜。问题、任务、要结果的必须回答，各处说明都这样写。对方不被叫醒，它那一行变成“已读”、不再等待，下一轮开始时在上下文里得知。只算它最后读到的那一条：同一轮里更早的消息（如正在做的任务）照常回答，送的是最后一步工作之后写的全部文字；调用之后才插进来的、调用时它还没读到的也照常回答（Claude Code 会说读到了哪条，别家按之后有没有工具调用结束来算，说不准时送回答）；2026-12-13 用 Pi 实测，两种都丢过回答。这一轮失败时照样告诉对方；还有工作留在后台的，那一行继续等，做完那一轮再回答（同一个对话连着发来几条时逐条记着，每一行都结束，回答只送一次）；留着一起送的话不受影响。
- 附带文件（两个工具的 `files`）：发送方主机上的文件路径，相对路径从调用方的工作目录算，每个最多 1GB，读不到就报错、什么都不发。同一台主机上复制进附件库，挂在这条消息上，对方 Agent 收到的是附件说明（名字和所在位置）。文字文件在 4 KB 以内、同一条消息合计不超过 16 KB 的照附件交给 Agent；更大的只在消息前写明名字、大小、所在位置和开头三行，要看时自己去读（`core/sent-files.ts`：Claude Code 会把提到的文件全文放进上下文，2026-12-12 一次 20 份测试输出约 11 万字节）。图片和不是文字的文件照旧；用户自己添加的附件不受影响；别的主机发来的、换 Agent 时交接过去的同样处理。另一台主机上的对方由那台主机分段拉取（`relay.piece`，和搬移对话一样走主机之间的连接），大小和内容校验都对上才存进它的附件库，再交给对话；没传完整就不送达，发送方的工具结果写明原因。对方主机太旧、不认附件时同样报错。带文件的回答不进待发箱：对方主机连不上就当场报错。工具说明要求脚本、存档这类文件用附件，不要把内容写进文字（2026-12-09 一个对话把两万多字的脚本编码进消息，光写就要几分钟）。

消息的文字保持原样，发送方记在 `from`，发送方是谁和该怎么做作为上下文放在消息前面，不显示（开始新一轮时由 `turnStart` 钩子加上，进入运行中的一轮时由 `send` 的 `context` 带上）。对方这一轮结束后，还没回答过的发送方各收到一次最后的回答：发送方空闲就开始新的一轮，正在运行就进入那一轮；被用户停止的一轮不发回。发回的回答与通知（`kind: notice`）不再触发回答，只有 Agent 再次发消息才算新一次沟通，所以两边不会自己一直说下去；每对对话的消息数有上限（`maxMessages`，默认 100）。Host 重启切断的一轮由 automation 接着做，接着做的那一轮结束时才发回。发送方的对话里有一条 `x.relay.sent`（“已发给”“已通知”“已收到回答”），`display.conversation` 是对方，点击打开；它不随步骤折叠。App 显示对方现在的名字，`display.text` 是当时的名字。App 把不是用户打的消息收起成一行“来自”谁，点开在左边显示全文，行尾的“↗”去那个对话；回答回来后，“已发给”一行不再显示（[relayed-messages.md](relayed-messages.md)）。改名：扩展记下每个对话用过的名字（只算人和模型起的，从第一条消息截出的不算），最多 10 个。

另一台主机上的对话经主机连接：发送方调用对方的 `relay.deliver`（带名字时由对方按名字找），对方以 `{machine, conversationId}` 为发送方发出，`from` 带 `machine`；对方回答或这一轮结束后调用发送方主机的 `relay.reply`，那边更新“已发给”并发回回答。发送方的主机连不上（离线或重启过）时回答存进扩展状态，它上线时一条一条补发，对方收到一条才从里面移除一条（对方按编号认出收过的），补发途中这边退出或对方又掉线，剩下的下次再发。消息也一样：对方关闭途中收到的不回答，等它回来用同一个编号重发。回答先放进对话，再把“已发给”标成收到。`display.machine` 是对方 Host 的编号，App 据此打开另一台主机上的对话。

**角色、任务板与发版**（团队就是项目里的对话加上角色）：

- 角色记在对话上（`ext.relay`：`role`、`duty`、`coordinator`，另有 `worktree`）。角色就是对话的名字（对话名旁不另写角色）：`team_set_role({role, duty?, conversation?, coordinator?})` 给这个或另一个对话（名字或编号）设置或清除角色，`role` 是几个字的名字，对话随即改名（按模型起的标题处理，App 播同样的改名动画，旧名字仍能找到它），`duty` 是一句它负责什么。协调对话的名字只说它管什么，不写“协调”，由 App 的图标标出。用户之后改了名字，角色跟着变。一个项目只有一个协调，设新的会去掉旧的；列表、团队面板里协调对话都排在第一个。角色变了，那个对话下一轮开始时得知；协调的说明里写着怎样汇总与发版。
- 之前设好的角色（写成“名称：细节”“名称（细节）”）在 Host 启动时一次改过来：冒号或括号前做名字、整段做说明，协调对话去掉“协调者”、取第一个短句（扩展状态 `rolesNamed` 记着已做过）。
- 跨项目、跨主机：发给另一个项目的成员，或在那里新开对话时，那个项目有协调对话就交给协调对话（另一台主机上由那边的 Host 判断），协调对话知道原本要给谁（`turn.ext.relay.meant`），发送方的结果里写着转给了谁。同一个项目里照常发给指定的对话。
- 任务板按项目（扩展状态 `board`，所有者 `project:<文件夹>`）：`team_tasks({id?, done?})`、`team_task_add({title, details?, for?, release?})`、`team_task_update({id, status?, note?, for?, release?})`。`team_tasks` 只列没做完的，说明和备注各给开头 200 字，并写有多少条已完成；给 `id` 返回那一条的完整内容，`done: true` 列出已完成的。添加和更新只返回编号、标题、状态、交给了谁（另一个对话认领时写明）和版本。状态是 open、claimed、done、blocked。`for` 是角色或对话：任务作为消息发给它，回答照常回来。变成 done 或 blocked 时告诉派任务的对话（用户派的发 App 通知），同一版（`release`）的任务全部完成时告诉协调对话。**一件事只叫醒对方一次**：这些话和成员用 `notify_user` 写给用户的话都先留着（`relay/held.ts`，存在扩展状态 `held` 里），这一轮结束时接在给对方的回答后面，对方没有在等回答就合成一条通知；每条消息都让对方开一轮、把整个上下文重读一遍，原来一个任务做完会叫醒协调三次（2026-12-12）。中途用 `conversation_reply` 回答时，留着的话跟着那次回答走。用户停止的一轮不发回答，留着的话照发；重启切断的由接着做的那一轮带上，“这一版都完成了”送出时再看一次看板、又有没做完的就不送，发送失败的留到这个对话下一轮结束或主机下次启动时再发。后台还在继续的一轮照常先回答，真正做完后再回答一次。
- 发布状态（扩展状态 `release`）：`release_begin({note?})`、`release_end`；同一项目的其他对话每一轮开始时看到发布状态，期间不合并到主线、不部署。另一个对话在发版时 `release_begin` 失败。正在发版的对话被归档或删除时自动解除。协调对话发版不先问用户，发完给汇总。
- 协调者改成员的设置：`team_set_agent({conversation, agent?, model?, effort?})` 只有协调者能用，改本项目另一个对话的 Harness、模型、思考强度，值按 `agents.list` 核对，走 `conversation.update`（扩展用 `HostApi.setAgentSettings`），正在跑的一轮不打断、下一轮生效；换了模型或 Harness 时返回里写明那个对话的上下文现在多大、新模型第一轮要整段重读，由协调者自己权衡，不自动压缩（用户定的：压缩有成本，也可能丢失细节）；换 Harness 时历史由交接扩展写进新会话；被改的对话里留一条不属于任何一轮的 `x.relay.settings` 记录，两端显示为“来自 …”样式的一行。
- 派新问题前先压缩：协调者给本项目的角色发 `conversation_send` 或 `team_task_add` 时可以带 `compact`（要保留什么，或 yes），Host 先排一轮压缩，消息排在它后面；没有可以压缩的内容时照常送达。
- 角色接班：`role_handover({summary, agent?, model?, effort?})` 由持有角色的对话调用，开一个同项目的新对话（不给 `agent`、`model`、`effort` 就用同样的设置），`summary` 是它的第一条消息（通知，不要回答）；角色、协调身份、它派出、负责与认领的未完成任务、工作树、发布状态都转给新对话，旧对话这一轮结束后归档。还在等的回答和留给旧对话的话都改发给接手的（扩展状态 `heir`，`answers.ts` 的 `heirOf`），不会把旧对话从归档里恢复；用户自己恢复了旧对话时照旧发给它。长对话每收到一次消息都要重读很多内容（参考 Claude Projects 的说明：空闲一小时以上再唤醒一个大对话，比新开一个更贵），协调对话按列表里的上下文用量请它接班。
- 建议新开对话：`conversation_propose({title, text, role?, agent?, model?, effort?})` 在调用方的对话里放一张卡（`host.ask` 的选项卡：名字、负责什么、运行在哪个 Agent 与模型、第一条消息），立即返回；用户点“开始”才开，新对话收到调用方的消息，回答照常回来。只有项目对话能用。
- 对话自己的工作树：`worktree_open` 在仓库的 `.orzen/worktrees/` 开工作树与分支（与委派子代理同一套，`shared/worktree.ts`，git 忽略这个目录），记在对话上；`worktree_close({discard?})` 在分支已合并到主仓库检出的分支、工作树没有未提交的改动时删除工作树与分支，`discard` 放弃未合并的改动。不放弃时不强制删除，交给 git 自己拒绝删有改动的工作树和没合并的分支；读不了工作树的状态时报错，不当成干净（状态只读到第一行，很长的输出也不会读失败）；git 没删掉的保留在对话上，可以再关。列表里显示每个对话的工作树与是否已合并，协调对话发版前照此核对。
- 整理成团队：`project_overview({project?})` 给出项目里每个对话的近况（Agent 与模型、状态、角色、开始与最后活动时间、轮数、旧名字、最近五次请求、最后的回答、最近改过的文件）和文档该写在哪里（扩展数据目录的 `plans/`）；工具说明写明步骤：写文档、在回答里给链接、等用户确认，再设角色（自己担任协调）、用 `conversation_archive` 归档、只删除用户点名的（`conversation_delete`）。内容会交给做整理的 Agent 的模型，所以只在用户要求整理时用。
- 给 App 的方法：`relay.team {cwd}`（项目未归档的对话与角色、说明、任务板、发布状态，协调对话在前）、`relay.setRole {conversationId, role, coordinator?, duty?}`（改名为角色）、`relay.addTask {cwd, title, details?, for?, release?}`（以用户的身份发给负责的对话）、`relay.updateTask {cwd, taskId, status?, for?, note?, release?}`；任务板、角色与发布状态变化时推送 `relay` 的 `teamChanged {cwd}`。

**只提醒和用户有关的**：别的对话发起的一轮（`from` 是另一个对话，或 relay 扩展自己发的任务板消息）安静地结束：不推送，对话原来已读到最后一件该看的事就保持已读。内核在一轮结束时判断（`transitions/turns.ts` 的 `told`）：用户插话进来、Agent 调用了 `notify_user`、出错（Host 重启打断的除外）的不安静；对话自己开始的一轮（后台工作结束后、自己约的唤醒）和它自己的子对话发回结果开始的一轮跟着上一轮：用户交给它、它交给子代理做的事做完时照常通知。对话记录带 `lastTurnQuiet`、`lastTurnAlert`；`noticedAt` 是最后一件该用户看的事的活动时间，不安静的一轮结束时更新，安静的一轮结束时 `readAt` 不早于它就把 `readAt` 推到最新，于是列表、角标都不把它算作未读，两端 App 不用另写规则。旧对话没有 `noticedAt`，下一轮开始时补成那时的活动时间。

- `notify_user({message})`（一开始就加载）：别的对话发起的一轮里，有给用户看的（发版汇总、等用户选的设计稿或决定、用户交代的事做完了、只有用户能解决的问题）时调用，`message` 是写给用户的话，可以几段（最多 8000 字，记在这一轮的 `alert` 上）；这一轮结束时照常推送，通知正文就是这段话，算未读；这一轮的最后回答只回给发起它的对话，不当作给用户的话。App 把 `alert` 当作这一轮显示给用户的话（交给“对话正文”）。只是互相确认“收到”“还在做”不用。用户发起的一轮里调用时说明本来就会通知，什么也不改；通知关掉的对话照样记下、算未读，但不推送。用户在这一轮只看得到这段话，所以要用户决定的事、数据和原因都要写进去，工具说明与各处说明都这样写。用旧参数 `reason` 调用时报错，要它用 `message` 写全了再调：模型会照前文的旧写法只写一句话，默默收下的话用户只看到这一句。会话说明、协调对话的说明、安静的一轮开始时的说明都写了：最后回答写给对方，要告诉用户的写进 `notify_user`。
- 协调模式（用户只看协调者给用户的话，成员的消息由协调对话读）：有协调者的项目里，协调者以外的项目对话（成员）收到别的对话发起的消息时带 `answersSender`（内核的 `SendInput.answersSender`，记在轮次上）：这一轮连失败也安静结束，不让用户的未读变化，失败原因照常作为回话回给发起它的对话（“这一轮没有完成：原因”）；被重启或额度打断后的继续也带上它。成员调用 `notify_user` 时不提醒用户，这段话在这一轮结束时和回答一起转给本项目的协调者（前面写明：这是写给用户的，由你决定告诉用户什么），协调者那一轮照常安静。成员的会话说明与安静轮次的说明相应改写。用户自己在成员对话里发起的一轮照常通知、算未读。没有协调者的项目照旧。
- 发送方在等回话时显示在后台继续（`continues: reply`）：发出的消息（本机与跨主机）在发送方的“已发给”条目标上 `awaiting`，对方回话、这一轮结束、被用户打断、被归档或删除时条目结束；全部结束后发送方回到空闲或未读。回话唤醒的那一轮按上面的规则不推送。

已知限制：Agent 不支持插话而排队的消息，被用户从队列里取走时，发送方那一行不会更新，也不会发回回答；建议卡在 Host 重启后点“开始”不再有效（卡片的等待在内存里）。

### memory

同一项目里各 Agent 共用一份项目记忆：就是 Claude Code 自己的 auto memory，Codex 与 Pi 也能读写。适配器说出自己的记忆文件夹（`AgentDriver.memoryFolder`，目前只有 Claude Code），扩展经 `HostApi.agentMemory(cwd)` 取得；其他 Agent 的对话会话打开时收到文件夹位置、索引 `MEMORY.md` 的全文（最多 200 行、2.5 万字）和与 Claude 相同的写法：一条一个文件，开头写名字、一句说明、类型（user、feedback、project、reference），要求类写原因与怎么照做，再在索引里加一行；已有的更新而不是重复，错的删掉，日期写成具体日期，不存仓库里已有的和只关这一次对话的。本机运行的 Claude Code 对话什么都不加，它读自己的。

记忆跟着项目所在的主机走，一个项目只有一份。项目在哪台主机，记忆就放在那台主机上 Claude Code 会用的位置，不管它装没装、用的是本机的还是借用另一台的：

- 本机没装 Claude Code：位置照样按它的规则算（它的文件夹下按工作目录命名的项目文件夹里的 `memory/`），Codex、Pi 照常读写；用到时才建。
- 之后装了 Claude Code：它的默认位置就是这里，直接看到已有的记忆。
- 卸载 Claude Code：Host 不删这个文件夹，记忆还在，Codex、Pi 继续用。
- 借用另一台主机的 Claude Code（这台没装或没登录，`agents/remote/choice.ts`）：那台主机上运行的 Claude 关掉自己的 auto memory（会话设置 `autoMemoryEnabled: false`），改为和 Codex、Pi 一样在会话打开时收到这台主机上的文件夹位置与索引，用这台主机的文件工具读写。`AgentDriver.readsMemory` 表示这个 Agent 在这台主机的会话会不会自己读记忆，借用时为否。
- 这台后来装好 Claude Code、不再借用：两边用的是同一个文件夹，不分叉。
- 以前借用时 Claude 在运行它的主机上给这个项目记的那份（那台主机 Claude 文件夹里给远端工作区的项目文件夹），第一次能连上时合进来：没有的文件照写，同名同内容的跳过，同名不同内容的另存为 `名字-2.md`，索引补上缺的行并改指新名字；合完删掉那边的文件。那台主机连不上或还是旧版 Host 时下次再试。

### harness-config

这台主机上各 Harness 自己的用户级 MCP 服务与 Skill（Mac 设置的“MCP 与 Skill”页）。写进 Harness 自己的配置，所以在终端里运行同一个 Harness 也生效；新会话读到，已打开的会话不变。Host 之间不知道彼此：App 连着每台主机，从一处读、向另一处写，所以同一台主机的 Harness 之间和不同主机之间是同一种操作。

各 Harness 怎样读写在适配器里（`AgentDriver.nativeConfig`，`agents/*/config.ts`），这个扩展不认识具体的 Harness。没有这个字段的（一般的 ACP Agent、服务器上转发到 Mac 的 Claude Code）不出现；装了但还没有模型的会出现。除此之外，每台主机始终多出一项“借用的 Harness”（`borrowed`，`contracts/borrowed-config.ts`），哪怕这台主机一个 Harness 都没装，用来管理它借用别的主机 Agent 时使用的本机 MCP 与 Skill。

| Harness | MCP | Skill 文件夹 | 插件带来的 Skill |
|---|---|---|---|
| Claude Code | 读 `.claude.json`；写用 `claude mcp add-json` / `remove --scope user`（它运行时不断重写这个文件，自己改会冲突） | `skills/` | `plugins/installed_plugins.json` |
| Codex | App Server 的 `config/read`（只取用户层）与 `config/value/write`（注释和其余内容不动） | `skills/`，共用 `~/.agents/skills` | `skills/list` 里路径在 `plugins/` 下的 |
| Pi | `mcp.json`（权限 600） | `skills/`，共用 `~/.agents/skills` | 无 |
| Antigravity | 读 `~/.gemini/config/mcp_config.json`；写用它自己的 `agy mcp add` / `remove`（`add` 整条替换并启用，原来停用的再 `disable`；不支持 SSE） | `~/.gemini/config/skills/`，共用 `~/.agents/skills`（1.5.19 在家目录之外运行也读这里） | 无 |
| OpenCode | 全局配置的 `mcp`：有 `opencode.jsonc` 用它，否则 `opencode.json`（`$XDG_CONFIG_HOME/opencode`）；命令和参数合成一个数组，超时是毫秒，停用是 `enabled: false`。1.4.11 以前的版本不认识工作目录 `cwd`，写了整个程序就打不开，所以不带这一项，并告诉用户；它自己的 `opencode mcp add` 是问答式的，用不了；文件里有注释时只读不写 | `skills/`，共用 `~/.agents/skills`（1.19.3 也读 `~/.claude/skills`，那是 Claude Code 的，不列在这里） | 无 |
| DeepSeek | 补丁文件里它的 MCP 客户端插件（`@deepseek-ai/dsh-mcp-client`）在 `insert` 列表里的条目：接入配置的 `profiles/acp/cordis.patch.yml` 和家目录的 `cordis.patch.yml`（后者对所有配置生效）。新加的写进家目录那份，不碰接入配置那份（那里还有它的服务地址）；已有的在原文件里改，注释和其余条目原样，写入前核对 MCP 以外的内容读出来和原来一样。文件删到没有条目时写 `[]`（空文件会让它起不来）；不支持 SSE；服务名最多 32 个字符 | `$DSH_HOME/skills/`，共用 `~/.agents/skills`（`DSH_AGENTS_HOME` 可改） | 无 |
| 借用的 Harness | Host 数据目录下的 `borrowed-mcp.json`（权限 600，损坏时拒绝覆盖，不支持 SSE，覆盖时保留原有超时）；禁止使用 `machine` 与 `orzen` | Host 数据目录下的 `borrowed-skills/`（独立存放，不与本地 Harness 共用） | 无 |

- `borrowed_mcp({action, name?, command?, args?, env?, cwd?, url?, headers?, toolTimeoutSeconds?})`：给 Agent 用的工具，用来查看、登记或移除本机“借用的 Harness”里的 MCP。`list` 只返回名称、类型与脱敏后的命令名或主机地址，不返回参数与密钥；`set` 和 `remove` 按当前对话权限处理，非完全放开模式弹出确认卡列出命令（含参数与非密钥环境变量值）或脱敏后的地址由用户确认，排队期间取消则不改配置，只对新开的会话生效。

- `harness-config.list()`：`{agents: [{id, name}], items: [{kind, name, agent, hash, detail, origin, plugin?, broken?, disabled?, size?, modified?, description?}]}`。`kind` 是 `mcp` 或 `skill`；`origin` 是 `own`、`shared`（共用文件夹）或 `plugin`；`broken` 是目标已不存在的链接；`hash` 跨 Harness、跨主机可比，不含密钥。
- `harness-config.read({kind, agent, name, cursor?})`：`{value}`。MCP 是共有字段的形式；Skill 是一页 `{chunks: [{path, mode, offset, data}], next}`，一页最多 4 MB，大文件分段，`next` 传回 `cursor` 取下一页。
- `harness-config.write({kind, agent, name, value})`：MCP 直接写；Skill 的 `value` 是 `{upload, chunks, done}`，写在临时文件夹，`done` 时才换进去。
- `harness-config.remove({kind, agent, name})`。
- `harness-config.cloneSkill({agent, url, path?})`：从 Git 仓库安装，`{name}`。仓库里有多个 Skill 又没写路径时报错并列出名字；GitHub 的 `/tree/<分支>/<路径>` 地址可以直接用。

约定：

- **MCP 的比较与复制：** 只看命令、参数、环境变量、工作目录、地址、请求头。超时不算不同（各家默认值不同），只有来源设了才写，否则目标保留自己的。只有一家才有的字段（Pi 的 `exposure`、Codex 的 `env_vars`、`enabled`）留在目标原来的条目里，不随复制带走。家目录写成 `~` 比较和传输，写入时换成目标主机的。不检查目标主机上有没有这个命令，用户自己决定装不装。
- **共用文件夹：** Skill 总是写进这个 Harness 自己的文件夹，让选择只影响它一个。一个 Harness 离开 `~/.agents/skills` 里的 Skill（移除或覆盖）时，还在读它的 Harness（共用这个文件夹的，或用链接指向它的）各得到一份真实文件夹，然后共用的那份删除。“借用的 Harness”使用自己独立的 `borrowed-skills/` 目录，不参与共用文件夹。
- **Host 自带的 Skill：** `Host/skills/` 里是我们自己写的 Skill（现在只有 `project-icon`），跟着 Host 进 Mac App、服务器的安装包和更新包，也在开源导出里；别人的 Skill 不放进来，要用的由自带的 Skill 在第一次用到时从原仓库装（`project-icon` 用的 `logo-design`）。Host 把它们装进这台主机上装了的每个 Harness 以及“借用的 Harness”（`bundled.ts`）：没有的放进它自己的文件夹（目标位置已有同名文件夹或文件时跳过，不覆盖）；Host 装过的，内容不同就地换成 Host 带的这份（在共用文件夹里的换那一份，读它的 Harness 一起更新）；从没装过而已有同名的，是用户自己的，不动。装过的记在扩展的状态里；装过又不见了，是用户删的，以后不再装回；用户自己装回来，又照常跟着更新。
- **UCU：** 只有正式主机（数据在平常的文件夹里；测试主机、别的数据目录里的主机以及没有图形界面的 Linux 服务器与群晖不做）在找得到 UCU 时，给每个还没有 `ucu` 的 Harness 以及“借用的 Harness”加上 UCU 的 MCP：名字 `ucu`，它的程序加 `mcp`；Mac 找 `~/.local/bin/ucu` 或 `UCU.app/Contents/MacOS/ucu`，Windows 的 WSL 只查当前 Windows 用户的注册表项、`%LOCALAPPDATA%` 和当前 WSL 用户的 `~/.local/bin/ucu`（不扫描其他账户，经 `wslpath -u` 换算路径，写入前试运行 `version` 确认 WSL 能启动 Windows 程序，并缓存结果避免反复拉起 Windows 程序）。Pi、OpenCode、DeepSeek 和“借用的 Harness”默认给 660 秒超时，避免切断等用户处理的一步。已有的不动；记录同 Skill，用户删了的不再加回。
- **什么时候装：** 每次启动（所以也是每次更新后），之后每分钟看一次装了的 Harness 和 UCU 有没有变，变了就再装一遍；Mac 首次启动装好 UCU 后调用 `harness-config.bundle()` 马上装。启动后的 `list` 等第一遍做完再列。
- **内容不同：** App 不自动选，列出各版本的位置、修改时间和大小，由用户选一份。插件带来的只能复制出去，不能在这里移除。

`Host/scripts/harness-config-e2e.ts` 用真实的 `claude`、`codex`、`pi` 在临时目录验证写入后程序自己读得到，Host 自带的 Skill 装进去后 Codex 的命令列表里有它。

### usage

`usage.summary({timeZone?, period?})`：从用量账（`usage/ledger.ts`）汇总：总计（全部 token、输入、输出、缓存读写、费用、请求次数、轮数）、峰值日、有用量的天数、连续天数，以及按天、按模型（带份额、用过它的 Agent，与最近一次记下的模型名 `name`）、按 Agent、按设备的明细。供客户端画用量页面。`period` 是 `today`、`week`（今天和前 6 天）或 `all`（默认），按所在时区的日历日期计算，结果带 `range {period, from, to}`。结果缓存到下一轮结束。

用量账：每一轮结束时，把它每个模型的用量加到结束时所在的 UTC 小时上，按来源（`orzen`，或导入的历史 `codex-manager`）、Agent、模型、发送者分开，一个 UTC 日一个状态键，一轮结束只重写当天。删除对话不动账；分叉复制过去的轮次（`copiedFrom`）与从原生会话导入的轮次（`imported`）不入账，它们在原来的地方算过或不是在这里运行的。约 4,600 轮的账约 69 KB，汇总约 2 毫秒。

账里同时记下模型当时在 Agent 列表里的名字（列表取自上一轮结束后读到的，不让一轮等 Agent 回答）。用量页先按现在的列表找名字，在用过它的每个 Agent 里找，都找不到才用记下的名字，再没有就显示编号。较早的账可能没有名字。

`usage.renameModels({agent, names})`：某个 Agent 的模型换了编号（`names` 是旧编号到新编号）：它的对话、跑过它的轮次（`model` 与每条用量）和用量账都改成新编号，账里同一小时的合并。Pi 的提供方改名（`pi-config.renameProvider`）经 `modelsRenamed` 同样改账。

`usage.conversations({timeZone?, period?, model, limit?})`：用了这个模型的对话，按用量从多到少取前 `limit` 个（默认 20，最多 50），返回 `rows` 与对话总数 `total`。结果缓存到下一轮结束或日期变化。

请求的数据里，Claude Code 的权限请求带 `sessionRules`：选“本对话允许”时放行的命令开头（取自 Claude Code 建议的规则）；放行时这些规则只在本会话有效（Host 把建议里的保存位置改为 `session`，原本多是项目的本地设置）。

`usage.day({timeZone?, date})`：某一天（`YYYY-MM-DD`）完成过轮次的顶层对话，用量页点日历的一天时用；导入的历史没有对话记录。

### pi-config

这台主机上 Pi 的模型提供方（`models.json`，含密钥）与扩展（`extensions/`），都可以按条目读写；按模型的提示词归 prompts 扩展（见下面 prompts 一节）。Pi 的目录由它的适配器给出（`AgentDriver.directory`，读登录环境里的 `PI_CODING_AGENT_DIR`），Host 没有 Pi 适配器时列表为空、修改返回 `unsupported`。MCP 在 `harness-config`。Host 之间不知道彼此：App 连着每台主机，从一台读、向另一台写（Mac 设置的“Pi”页）。写入后让 Pi 适配器重新探测，`agents.list` 随之更新。

`pi-config.list()`：`{installed, items: [{kind, name, hash, detail}]}`，`kind` 是 `provider` 或 `extension`；`hash` 只用来比较两台主机的内容，不含密钥。Host 自己装的 `orzen-model-prompts.ts` 与备份文件不列。

`pi-config.read({kind, name})`：`{value}`。扩展是 `{files: [{path, data}]}`（base64，不超过 8 MB），其余是配置里的那一项。

`pi-config.write({kind, name, value})`、`pi-config.remove({kind, name})`：只改这一项，文件里别的内容不动；配置文件权限 600；扩展整个写好再换进去。Pi 在会话开始时读这些，已打开的对话要重新打开。

一个提供方的模型可以增减、调整顺序、设默认模型。顺序就是 Pi 的顺序：`get_available_models` 按 `models.json` 里的先后列出，App 的模型菜单照这个排。

`pi-config.models({name})`：`{models: [{id, name, contextWindow, maxTokens, reasoning, image}]}`，不含密钥。

`pi-config.offered({name, id?})`：提供方的服务列出的模型（OpenAI 方式的 `GET {baseUrl}/models`，`anthropic-messages` 用 `/v1/models`，带它的密钥与请求头，`$名字` 从环境变量读），每个附上做好的配置 `entry`（JSON 文本，写入时照原样，键的顺序不被 App 打乱）与 `known`；给了 `id` 时不问服务，只做这一个。配置取自 Pi 的公开模型目录 `https://pi.dev/api/models`（Pi 自己也用它覆盖自带的目录，缓存 4 小时，连不上时 `catalog: false`、只写 `id`）：模型本身的上下文、最大输出、是否思考、能否看图，优先取做模型的那家（anthropic、openai、deepseek、zai、moonshotai 等），没有时取转售方的；思考级别与 `compat` 只在做模型的那家、并且协议相同时才取，转售方的接法（例如 Qwen 套餐的 `thinkingFormat: qwen`）不照搬。同一提供方已有模型单独走另一种协议时（例如网关上的 Claude 走 `anthropic-messages`、地址不带 `/v1`），同类新模型照它写 `api` 与 `baseUrl`。不写价格（网关的价格各不相同）。

`pi-config.setModels({name, models, added?, changes?})`：`models` 是模型编号的新顺序，已有的原样保留，没列的删掉，`added` 里是新模型的 `entry`；`changes` 按模型编号改它的显示名称、`contextWindow`、`maxTokens`、`reasoning`、能否看图（写成 `input`），各字段留在文件里原来的位置，数字给 null 就删掉、交给 Pi 的默认（上下文 128000、输出 16384），名称和编号一样也删掉；提供方的其他字段不动。

`pi-config.setDefault({model})`：把 `提供方/模型` 写进 Pi 的 `settings.json`（`defaultProvider`、`defaultModel`），其他设置不动；在 Pi 终端里选模型也写这里。Pi 适配器探测时用 `get_state` 读出新会话从哪个模型开始，在 `agents.list` 里给它标 `default: true`；App 在没选模型时用它。

`pi-config.renameProvider({name, to})`：改渠道名。提供方在 `models.json` 里换个名字、位置不变，凡是写作 `提供方/模型` 的地方一起改：Pi 的 `settings.json`（默认模型、`enabledModels`、`modelThinkingLevels`、`compaction.modelOverrides`）、按模型的提示词，以及这台 Host 上用这些模型的对话（`HostApi.renameModels`，否则 Pi 启动时找不到模型、直接报错退出；已打开的会话照用旧名，下次打开才用新名）。返回改了几个对话。新名字不能有空格、`/`，不能和已有的或 Pi 自带的提供方同名（自带的从 Pi 的公开模型目录读，`PI_OFFLINE` 时不读）。设备或项目记着的旧模型名，新对话时 App 不再发给 Host，交给 Agent 的默认（`AgentInfo.listed`）。

“Pi”页的提供方点开是这些模型：最上面可以改提供方的名字；拖动排序、悬停出现“编辑”“设为默认”“移除”（无障碍操作还有上移、下移），点一行或“编辑”弹出它的名称、上下文、最大输出、思考与图片（数字可写 200k、1M 或带逗号）、“添加模型”列出服务还有的模型可搜索，搜不到的可以按输入的编号添加。保存时写到与来源主机内容相同的每台主机（标题下写明是哪几台），内容不同的主机不动。

按模型的系统提示词，目前是 Pi 的（第三方模型都走 Pi）。模板放在 Pi 自己的目录里（`~/.pi/agent/model-prompts/`，`PI_CODING_AGENT_DIR` 优先）：一个模板一个 Markdown 文件，文件头写模式，`models.json` 写每个模型（`提供方/模型`）用哪个模板，一个模型只有一个模板。存第一个模板时，Host 把 `prompts/pi-model-prompts.ts` 装进 Pi 的扩展目录（`orzen-model-prompts.ts`），以后 Host 启动时跟着更新；所以终端里直接用 pi 也生效，Host 的 Pi 会话照常加载用户的扩展。

Pi 每一轮开始（`before_agent_start`）按当时的模型读映射与模板：`append` 作为单独一段（`model_instructions`）放在 Pi 的提示之后；`replace` 顶替全局指令（Pi 目录里的 AGENTS.md 或 CLAUDE.md，没有时补上一份），项目里的 AGENTS.md 保留。文件每轮都读，改了模板，下一轮就用；对话中途换模型，下一轮换成新模型的模板。已有对话里 Pi 把改动作为一条系统更新接在后面，最前面的系统提示不变，模型可能仍照着自己之前的回答。用真实 Pi 验证过：替换模式顶替了全局 AGENTS.md，追加与没有模板的模型各自正确，经 Host 的会话中途换模型后套用新模型的模板。

`prompts.templates({agent?})`：`{templates: [{name, mode, content, models, updatedAt}], installed}`。

`prompts.saveTemplate({agent?, name, mode, content, models, previous?})`：写入模板并让它恰好用于这些模型（别的模板的模型移过来，原来有、现在没列的回到 Pi 自己的提示）；`previous` 是改名前的名字。

`prompts.removeTemplate({agent?, name})`：删除模板与它的模型。

### agent-updates

这台主机上各 Agent 程序的版本与更新（Mac 设置的“Agent 版本”页）。每个 Host 只管自己，App 连着每台主机，把它们放在一起。怎样更新由各适配器说（`agents/<名字>/program.ts`，`AgentDriver.program`），与它运行时用同一套查找位置；扩展只管状态、版本比较与回退的流程。

`agent-updates.status()`：`{agents: [{id, name, version, latest, checked, runnable, installable, state, error}]}`。`version` 为空表示这台主机没有；`checked` 为假表示查不到最新版本，这不算错误，不提供更新；`runnable` 是这台主机的 Node 能否运行最新版；`state` 是 `idle`、`installing`、`failed`。最新版本 30 分钟内不重查。

`agent-updates.install({agent, version?})`：开始更新，立即返回，进度看 `status`。

| Agent | 查最新版本 | 更新 |
|---|---|---|
| Pi | npm | Host 所用 Node 旁边的 npm 全局安装；新版本启动不了时退回原版本；没有 Pi 的主机也能装，Host 的 PATH 找不到 `pi` 时在 `/usr/local/bin`、`/opt/homebrew/bin`、`~/.local/bin` 中第一个能写的地方放一个脚本，Pi 的适配器也在这些地方找 |
| Codex | npm 的 `@openai/codex` | 它自己的 `codex update`。没有 Codex 的主机不提供安装，因为装完还要登录 |
| Claude Code | 它自己查的地址 `downloads.claude.ai/claude-code-releases/latest` | 它自己的 `claude update`。显示这台主机自己的；借用别的主机的 Claude Code 时，这里仍是本机的（没装就显示没装） |
| Antigravity | 官方安装脚本的发布清单（`manifests/<系统>_<架构>.json`） | 它自己的 `agy update`（查版本时带 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 禁止自动更新）；没有时不提供安装。通过 `lateAgent` 延迟发现的 Agent 在每次查询或更新时同步 |

更新成功后 Host 调用 `driver.updated()`：丢掉探测结果，下次看到新版本。Codex 所有会话共用一个 App Server，还是旧版本，等没有会话时结束，下一个会话启动新版本；Pi 与 Claude Code 每个会话一个进程，下次打开就是新版本。

### prompts

各 Agent 的提示词分层管理，各主机一致，设计与各层怎样送到每家见 [prompts.md](prompts.md)。

- `prompts.get()`：`{layers, files}`。`layers` 是同步的那一份：`rules`（各 Agent 的全局规则文件，按 Agent）、`harness`（用户给某个 Agent 追加的）、`templates`（按模型的模板，`{agent, name, mode, content, models}`）、`version`（最后一次改动的时间与主机）；`files` 是这台主机上各 Agent 的规则文件：有没有、多少条、是否和保存的一样。
- `prompts.machines()`：每台在线主机的 `files`。
- `prompts.rules({agent})`：`{content, kept}`，保存的规则，没有就是这台主机的文件。
- `prompts.setRules({agent, content})`、`prompts.releaseRules({agent})`：保存规则文件并写到每台装了这个 Agent 的主机；放开后各台的文件不再改动。
- `prompts.compare({left, right})`：两家规则逐条对齐，`status` 是 `same`、`changed`（写法不同）、`left`、`right`（只在一边）。`prompts.copyRules({from, to, lines})`：把条目复制到另一家，放在同名小节末尾，没有这一节就在最后加上。
- `prompts.setHarness({agent, content})`：给这个 Agent 追加的内容，开会话时排在 OrZen 加的之后。
- `prompts.templates`、`saveTemplate`、`removeTemplate`：按模型的模板，`agent` 默认 `pi`。`replace` 只有 Pi 能用；一个模型只属于一个模板。
- `prompts.compose({agent, model?, conversationId?})`：这个模型按顺序收到的各段（内置提示只有标题），`repeats` 是不同段里说了两遍的条目。OrZen 加的那几段按一个对话算出（给了就用它，否则用这个 Agent 最近的项目对话）。

### limits

`limits.get({agent?, refresh?})`：能读取额度的 Agent 的账户窗口（Claude Code、Codex：已用百分比、重置时间、窗口长度、套餐）与余额（Pi：`models.json` 里每个提供方的网关若是 new-api 或 One API，用它的 key 查询 `/api/usage/token`，按 500,000 额度单位为 1 美元换算出已用与剩余，没有上限时剩余为空）。结果缓存 1 分钟。

另外还有（参照 T3 Code）：

- 模型自己的每周窗口：Claude 的 `rate_limits.model_scoped`（现在只有 Fable），窗口带 `model`，编号 `model:fable`。客户端的双圈只画账户窗口。
- `extraUsage`：Claude 的额外用量，开启时才有。先读 `rate_limits.spend`（金额是最小单位，带 `exponent`），没有再读 `extra_usage`（美分）。
- `credits`：Codex 的积分，`account/rateLimits/read` 的 `rateLimits.credits`，`balance` 是字符串，转成数字。
- `resets`：账户获得的额度重置，先用的排在前面。每项有编号、可用次数、清空哪些窗口（窗口编号）、到期时间。
  - Codex：同一响应的 `rateLimitResetCredits`，每张清空 5 小时与每周两个窗口，按到期先后排列。Codex 列出的比可用数少时，其余合成一项 `next`，兑换时由 Codex 自己挑。
  - Claude：SDK 不给，要直接请求 `GET api.anthropic.com/api/oauth/usage?cedar_ember=1`，读 `cedar_ember.grants`（只保留 `usable_now`、未暂停、未过期的），`next_grant_id` 排第一；`clears` 里的 `seven_day_overage_included` 就是 Fable 的窗口。这个接口按账号限制次数，Claude Code 读额度（`/usage`）也请求它。每次读额度都请求会一直被限流（429），重置跟着消失；被限流时 Claude Code 返回自己缓存的额度，额度照常显示，看不出来。借用这台主机 Claude Code 的其他 Host 与各个 App 都会定时来问，所以驱动把读到的额度保留 10 分钟，大家共用这一份，对话运行时 Claude Code 推送的 `rate_limit_event`（用量 0 到 1、重置时间）直接更新它，Fable 对应 `seven_day_overage_included`。重置卡在读额度时检查保存的结果，超过一天就重新查询一次；用掉一张后立即重查（被限流时在保存的结果里减一）；设置里的“查询”也会马上查（`limits.queryResets({agent})`）。结果写进数据目录的 `claude-resets.json`，`limits.get` 给的是这份结果，`resetsQuery.checkedAt` 是查询时间。返回 429 时按 `Retry-After`（没有就 5 分钟）等待，期间不再请求，同时进行的查询共用一次请求。登录令牌在 Mac 上读钥匙串 `Claude Code-credentials`（设了 `CLAUDE_CONFIG_DIR` 时服务名后加目录 SHA-256 的前 8 位），其他系统读 `.credentials.json`。

`limits.reset({agent, reset})`：用掉一次重置，回答 `{outcome, limits}`。`outcome` 是 `reset`（已清空）、`nothingToReset`（没有可清空的窗口）、`noCredit`（没有可用的重置）、`alreadyRedeemed`（同一次尝试已经兑换过）；`limits` 是重新读取的额度。同一个 Agent 同时只兑换一次。每张重置的请求编号保留到对方给出结果，失败重试时用同一个编号，不会兑换两次。

- Codex：`account/rateLimitResetCredit/consume({idempotencyKey, creditId?})`，App Server 自带的方法。
- Claude：`POST api.anthropic.com/api/organizations/{组织}/reset_rate_limits`，请求体 `{program: "cedar_ember", grant_id, request_id}`，组织取 `.claude.json` 的 `oauthAccount.organizationUuid`。这不是公开接口，与 T3 Code 的做法相同（T3 在 Mac 上不读钥匙串，所以没有这项）。`cooldown`、429、`unavailable` 报错；`unavailable` 保留请求编号。
- 别的主机上的 Agent 经远程通道的 `resetLimits` 兑换。
- 每张重置带 `label`，是 Host 按它清空的窗口起的名字：清空账户的全部窗口是“全量重置”，只清空模型自己的窗口是“Fable 重置”这样的，其他按窗口名写。App 照原样显示，不写死，因为重置的种类会变。

客户端：侧边栏底部的双圈与悬停面板只显示两个窗口（`LimitWindow.glance`）：账户的最短与最长窗口；账户只有一个窗口时（Claude 现在没有 5 小时），内圈是模型自己的窗口，只写模型名（“Fable”，不写“每周”）。积分、额外用量与重置都在设置里：每个 Agent 一行“重置 可用 N”，点开列出每一张（不合并，每张写到期时间，右边“使用”，确认框只写“使用全量重置？/ 每周和 Fable 恢复满额”），Claude 的最后一行是上次查询时间和“查询”。Mac 在“设置 → 用量”。

### checkpoints

每一轮开始与结束时给工作目录拍快照（git 仓库，或 Host 建的聊天文件夹），写在隐藏引用里，不动用户的索引与分支。每一轮的改动文件是一个 `x.checkpoints.turn` 条目；`checkpoints.diff({conversationId, turnId?, path?})` 返回这一轮或整个对话的改动文件与补丁，`checkpoints.restore({conversationId, turnId, confirm?})` 把文件还原到这一轮开始之前（先预览，确认后执行，执行前保存当前状态）。见 [branching.md](branching.md)。

每一轮开始时还告诉这一轮的 Agent，同一个工作目录（同一个 git 顶层）里还有哪些对话在改文件（`overlap.ts`）：不算自己的上下级；正在运行的对话列出它这一轮开始后这里变了哪些文件（两次快照之差），三天内活动过的空闲对话列出它最近三轮改过、现在仍未提交的文件；并要求改文件前开自己的分支和工作树，做完合并回主线再清理，不碰别人改的文件。没有这样的对话时什么都不加。

仓库没有跟踪（也没有忽略）的文件超过 10 MB 时不进快照：视频、安装包、下载的数据会让快照越积越大，写进去还会超过每条 git 命令一分钟的时限，命令被终止时留下写了一半的临时文件。这样的文件不出现在一轮的改动里，还原时也不动它；仓库已经跟踪的大文件照常拍。

过期的快照每天清理一次（`cleanup.ts`，Host 启动 10 分钟后第一次；`checkpoints.sweep` 立即清理并返回删了多少），规则见[存储与清理](#存储与清理)。Host 自己的快照目录（聊天文件夹）删掉过期的快照后立即回收空间（`git gc --prune=1.hour.ago`，一小时内写的对象可能属于正在拍的快照），删光了就整个删掉（有对话正在那个文件夹里运行时除外），写了一半的临时文件超过一小时删掉；属于这个 Host 不认识的对话的快照直接删。用户的仓库里只删引用，空间由 git 自己的整理以后回收，Host 不在用户仓库里运行整理；不认识的对话的快照只按 30 天删，因为同一台主机上可能有别的 Host（测试用的）也在这个仓库里拍快照。快照删掉后，这一轮的“查看改动”和还原回答“快照已经清理”。

快照复制用户的 git 索引时保留它的修改时间：git 对和索引同一秒写入、大小没变的文件会重新比对内容，副本若换成复制时的时间，这样的修改会被当作没变。

### machine

`machine.info()`：Host 所在主机的类型、型号与系统，第一次被问时读一次（App 按它画主机的图标）。macOS 读 `system_profiler SPHardwareDataType` 的型号名称（MacBook Air、Mac mini…，硬件编号如 `Mac15,13` 看不出是哪一类）与 `sw_vers`；群晖由 DSM 才有的 `/etc.defaults/VERSION` 认出，型号读 `/proc/sys/kernel/syno_hw_version`（或 `synoinfo.conf` 的 `upnpmodelname`）；其他 Linux 读 `/etc/os-release` 与 DMI 的产品名（VPS 上是 KVM）。类型是 `macbook`、`mac-mini`、`mac-studio`、`imac`、`mac-pro`、`mac`、`synology`、`server`。

### keep-awake

只在 macOS 加载。有一轮在运行，或 30 分钟内有到期的任务（例如额度恢复后继续）时，用 `caffeinate -i -w <Host 进程>` 阻止空闲睡眠，全部结束后释放；Host 退出时它也跟着结束。合上盖子且用电池时系统仍会睡眠。

### titles

用模型给对话起标题，做法参考 T3 Code：用户新建的对话开始第一轮时，在后台把第一条消息交给模型，要求 8 个词或 20 个汉字以内、概括主题与目标、不照抄消息、用消息的语言。结果写入标题（`titleSource: "generated"`）；有人改过的标题（`user`）不会被替换。生成失败时保留从第一条消息截取的标题。

- 用哪个模型：设置 `generators`（`models` 类型）按对话所在的 Harness 分别指定 Agent 与模型，可以是别家的，App 在设置的“扩展 › 自动标题”里用菜单选择。没有指定（自动）时只用对话所在的那一家，因为第一条消息会交给起标题的模型（用户 2026-12-04 定下）：
  - 这一家自己会给会话起标题（`AgentCapabilities.titles`）就用它起的，不再另外调用模型。Claude Code 在新会话第一轮开始时用它自己的小模型（跟着它的 Haiku 设置）起标题，写进会话记录的 `ai-title` 行，适配器在第一轮结束前读出（2.1.318 实测）；Antigravity 由 Google 的服务端起，经 `session_info_update` 发来，不一定是消息的语言（1.5.19 实测一次英文、一次中文）；OpenCode 用它配置里标题 Agent 的模型或 `small_model` 起，协议不发，第一轮结束前从 `session/list` 读（1.19.3）。适配器把它报成 `info` 事件的 `title`，Host 发出 `agentTitled`。第一轮结束还没收到时，再按下一条自己起。
  - 不自己起标题的（Codex、Pi、DeepSeek）用这一家标了 `light` 的模型，没有就用它的默认模型。`light` 按档位名标：haiku、luna、flash、mini、nano，几个都符合时取名字里版本号最新的（`agents/light.ts`，各适配器共用）；OpenCode 配置里指定了标题模型时标它。2026-12-04 本机：Claude Code 是 `haiku`，Codex 是 `gpt-6-luna`，OpenCode 是 `opencode/deepseek-v4.1-flash-free`，DeepSeek 是 DeepSeek-V4.1-Flash，Antigravity 没有（用默认模型）。Codex 的终端会自己起标题，但应用服务端不起（0.172.0）。
  - 这一家不可用（没装、启动不了、没登录）时不起标题，记一条日志，不换别家。
- `titles.regenerate({conversationId})`：根据第一条与最近的消息重新起标题，用上面同样的模型（不读这一家自己起的）；这是用户要求的，有人改过的标题也会被替换。这一家用不了或生成失败时报错、标题不变，App 显示一条“没能重新生成标题”。
- 生成通过适配器的单次生成能力（`AgentDriver.generate`，扩展里是 `host.generate`）：不带工具、不保存会话。Claude Code 用 SDK 加 `--no-session-persistence` 等价的 `persistSession: false`，不加载设置与钩子；Codex 用临时线程；Pi 用打印模式；ACP Agent 在 Host 自己的文件夹（`acp/<agent>-models`，不出现在会话列表里）开一个不带 MCP 的会话，工具的权限请求一律拒绝，用完关掉，能删的删掉（OpenCode 用它自己的命令删；Antigravity、DeepSeek 没有删除的办法，留在那个文件夹里）。Agent 报错时一律算生成失败：Claude Code 没登录、额度用完、模型不存在时以“成功”结束、把报错当回答（`is_error` 为真，2.1.318 实测“Not logged in · Please run /login”），Host 按失败处理；Codex 的报错在这一轮的 `error` 里，Pi 以非零退出；Antigravity 把额度用完说成回答（“⚠ Individual quota reached…”），按额度用完处理。不可用的 Agent（包括装了但没登录的）`host.generate` 直接拒绝，不启动它。
- 验证：`Host/test/titles.test.ts` 用测试替身覆盖自动时不跨家、没登录时不起也不换家、用户设了别家就用别家、自己起标题的那一家与第一轮结束时的补救；`Host/scripts/titles-e2e.ts` 用本机真实的 Agent 各起一次标题、再重新生成一次，打印标题是怎么起的、用了哪家哪个模型，跑完删掉测试对话（`E2E_AGY_MODEL` 给 Antigravity 换一个还有额度的模型）。
- 2026-12-04 之前，没登录的 Claude Code 的报错曾被写成标题；Host 每次启动时找出模型写的、正好是 Claude Code 报错的标题，改回从第一条消息截取的标题（`#restoreErrorTitles`，536 个对话约 20 毫秒；修好后不会再产生，所以只有第一次启动找得到）。

### commands

用户用过的斜杠命令：每轮开始时，用户（任一设备）发来的以 `/名字` 开头、后面是空格或结尾的消息，记下这个 Agent 的这条命令的时间；Agent 或扩展发的不算，`/Users/…` 这样的路径不算。`commands.recent({agent})` 返回 `{ used: { 名字: 毫秒 } }`，客户端的命令列表据此把最近用过的排在前面。

### preferences

App 共用的设置，每台主机各存一份（各主机装的 Agent 不同），例如默认 Agent、各 Agent 的默认模型、思考强度与权限模式，以及输入框里显示的 Harness 列表（`composerHarnesses`，最多 4 个；未设置时优先取前 4 个可用的，顺序按主机返回）。`preferences.get` 读取；`preferences.set({values})` 合并写入，值为 `null` 的项删除，总大小不超过 64 KB。`preferences.change({path, value | add | remove})` 只改一项：`path` 是一串名称，指到要改的设置（如 `["projectNames", 文件夹路径]`、`["agents", "codex", "effort"]`），`value` 换上新值（`null` 删除，删空的上层一起去掉），`add`、`remove` 往那里的列表加入或取出一项。它按当时存的设置修改，两台设备同时改不同的项都保留；App 改项目名和新对话默认值都用它，保存失败时界面退回 Host 上的设置并提示（整张表写回会让两台设备互相覆盖）。Host 只保存，不解释内容，App 新增设置项不需要改 Host。自动继续的默认值是 automation 扩展自己的设置。项目改的名字在 `projectNames`（文件夹路径对应名字），各设备显示相同。写入后 Host 向所有连接推送 `preferences.changed`（当前全部设置），其他设备马上更新。用量圈的顺序与开关在 `limitsDisplay`（`order`、`hidden`、设置时间 `at`）：额度按账号跨主机显示，所以 App 改它时写进每台连着的 Host，读的时候取 `at` 最新的一份；Mac 左下角的“用量”按它排、只显示开着的。

[批量整理对话与项目](conversation-organization.md)也通过这个扩展保存方案和项目显示名。模型先读紧凑清单，必要时补看少量摘要，提交报告，在用户确认后执行。

### library

搜索：`library.searchPage({query, limit?, cursor?, cwd?})`（只搜消息正文，从新到旧，`cwd` 限定一个项目；返回 `hits`：对话、条目编号、轮次、位置、命中处的片段与时间，以及 `cursor`，传回去取下一页，读到最早一行时为 `null`）。按表的行号一段段读（每段 2,000 行，两万个对话的规模库上一段约 10 毫秒、最长约 70 毫秒），段与段之间让 Host 处理别的消息；一页凑够 `limit` 条或找了 1.5 秒就返回已找到的。常见词第一页约 0.06 秒，读完整张表约 6–8 秒，期间回答与请求照常。MCP 工具 `search_conversations` 让 Agent 也能按标题与消息搜索以前的对话，返回片段。

### import（可选）

在 Host 之外开的 Claude Code、Codex、Pi 会话不会自动出现；用户在 App 里打开“导入旧会话”，挑选要导入的会话。

- `import.candidates {agent, cwd?, query?, limit?, archived?, all?}`：这台主机上这个 Agent 的原生会话（`limit` 最多 200；`all` 或有 `query` 时先读完整个列表再筛选，`all` 时不截断，Mac 的导入窗口用它，较早的会话也能找到和全选）（`archived` 时只列它归档的，Codex 用 `thread/list` 的 `archived`，Claude Code 与 Pi 没有归档），从新到旧，含编号、标题、工作目录、时间、是否已导入（`imported`）、文件夹是否还在（`folderExists`）、导入时没有保存图片和文件、可以补回（`repairable`）。来源：Claude 用 SDK 的 `listSessions`；Codex 用 App Server 的 `thread/list`（包括脚本与其他程序发起的旧会话，留出子代理与临时线程）；Pi 读取 `~/.pi/agent/sessions`（`PI_CODING_AGENT_DIR` 可改）每个文件的开头。
- `import.run {agent, nativeIds, directories?, archived?}`：逐个建立对话，一个失败不影响其他；`archived` 时导入的对话直接放进已归档。`directories` 把原生会话编号映射到新的绝对路径（原来的文件夹已不在时用），Host 确认路径存在后用它作对话的目录；`import.candidates` 的结果带 `directoryMapping: true` 表示支持。Claude Code 与 Pi 按目录保存原生会话，改了目录之后能否接着原会话还没有用真实 Agent 验证。内容用适配器现有的转换代码从原生记录转成条目（Claude 由适配器自己读会话记录：从最后一条消息顺着父条目往回读，遇到压缩点就从压缩前的最后一条接着读，再经过与实时相同的映射；SDK 的 `getSessionMessages` 只从最后一次压缩读起，压缩过的长会话会只剩最后几轮。Claude 工作时用户发的消息成为那一轮里的插话，后台任务的通知不算用户的消息，其中后台子代理的结果回到启动它的那一轮的子代理条目，每一轮的时间取自记录；SDK 的摘要读不到工作目录时也从记录里取。Codex 用 `thread/read` 的轮次与条目，Pi 用会话文件当前分支上的消息），每一轮的位置记录与实时一样，导入的对话也能回退和分支。对话的原生会话指向原来的会话，之后发消息就在原会话上接着做；对话的活动时间取原会话的时间。原来 Codex App 的 `~/Documents/Codex/`、T3 Code 的 `~/.t3/scratch/`、各 App 自己的数据目录 `~/Library/Application Support/` 与 `~/Library/Caches/`（Claude App 不选文件夹的会话在 `Application Support/Claude/scratch-workspaces/`；这些都是导入设置 `chatRoots` 的默认值）与 Host 聊天根目录下的会话导入为聊天；直接在家目录、桌面、文稿、下载这几个文件夹本身开的会话也导入为聊天（导入设置 `chatFolders`，它们里面的文件夹不受影响）；其余为项目；在 git worktree 里开的会话（比如 Claude App 的 `<仓库>/.claude/worktrees/<名字>`）目录不变，`project` 记成所属仓库，归到那个仓库的项目下，worktree 已删掉时按 `.claude/worktrees/`、`.orzen/worktrees/` 的位置认。新建和移动对话时同样记下 `project`。用户消息里带的图片、声音和嵌入的文件存为附件，只有链接的写成“附件：名字（地址）”，不去读取链接（ACP 的历史）；之前导入时没存附件的 Antigravity 会话标成 `repairable`，在导入窗口里再选一次只补回这些用户消息，不动之后的轮次。ACP 的历史按消息编号区分相邻的两条用户消息，没有编号才按相邻片段合并；原来的工作目录不在时读取失败，要在导入窗口里给它选新文件夹，加载历史就用新文件夹。导入的轮次没有逐轮时间时，开始和完成时间留空，回答下方不显示导入当天的时间。工具结果里以 base64 带回的图片、声音与文件不保存（MCP 与动态工具结果里的图片块、文字里的 `data:` 地址），实时与导入一样。导入的轮次带 `ext.import: true`，没有用量数据；对话带 `ext.import: {agent, nativeId, importedAt}`，导入时就是已读（在原来的 Agent 里看过了）。
- `import.all {agents}`：首次启动的“全部导入”。把这些 Agent 还没导入的原生会话（含 Codex 归档的，导入后也是已归档）在 Host 里一个接一个导入，立即返回进度；发起的 App 关掉或断开都不影响。同一时间只有一次，进行中再调用返回当前进度。进度 `{running, agents, total, done, imported, failed: [{agent, nativeId, error}], unlisted: [{agent, error}], startedAt, finishedAt}`：`total` 在各 Agent 列完之前是 0，`unlisted` 是列不出会话的 Agent；`import.progress` 读当前或上一次的进度（还没有时为 `null`），进行中每半秒最多推送一次扩展事件 `progress`，开始导入和结束时各推一次。进度和待导入的清单存在扩展状态里，Host 重启后自动接着做，已导入的跳过。各 Agent 的列表读完所有页；来源重复返回同一页时这个 Agent 记进 `unlisted`，不把读到一半的列表当成全部。`import.run` 仍是一次最多 50 个。
- `import.selected {agent, id, nativeIds, directories?, repairs?, archived?}`：Mac 导入窗口的手动导入，整批交给 Host 在后台做，立即返回进度（多带 `id` 和成功的编号 `succeeded`）；`repairs` 是要补回附件的已导入会话。来源和编号在开始时固定，同一时间一批，Host 重启后接着做。`import.selectedProgress {id?}` 读它的进度；窗口按成功的编号去掉勾选，失败和没做的留着。
- `import.counts {agents}`：首次启动问“导入已有对话”时用，返回 `{counts: {agent: 个数}, unlisted: [{agent, error}]}`，是各 Agent 还没导入的原生会话数（含归档的）；列不出会话的 Agent 记 0，原因在 `unlisted`，首次启动显示“读取失败”而不是当成没有历史。Antigravity 读额度用的会话按标记文件和数据目录的布局认出，同一台 Mac 上别的 OrZen 留下的也排除。
- 内核的状态转换 `importConversation` 在一个事务里写入对话、原生会话、轮次与条目；适配器的可选能力 `listSessions` 与 `readSession`；扩展通过 `host.nativeSessions` 与 `host.importSession` 使用。
- 已导入的会话按原生会话编号识别，不会重复导入。原生会话文件保持不动，是否清理随存储清理规则另定。

## 重启

Host 启动时先绑定端口（第二个 Host 在这一步退出，不碰共享数据），结束上次留下的 Agent 进程，再加载扩展；由启动器运行时在这里报告“准备好了”，等启动器确认（见 [host-updates.md](host-updates.md)），这之后才接受连接。然后接回上次留下、还在运行的 Agent 会话（这些轮次接着运行），再结束其余未完成的工作（见“停止”），每个被结束的轮次照常发出 `turnEnded`，扩展据此处理（automation 安排继续、webhooks 通知）。最后启动任务执行器，中断时正在执行的任务重新执行，关闭时排下的继续任务也在这时到期执行。下一条消息续接原来的原生会话。
