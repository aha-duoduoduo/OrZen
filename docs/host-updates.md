# Host 的更新

第一、二部分（启动器、重启后的续接）已实现，见“实现：启动器”；只改了扩展的更新不重启，见“只改了扩展的更新”；第三部分是以后的设想。

## 为什么

Host 上总有对话在运行，等它空闲了再更新不现实。各端 App 的更新不受影响，这里只讲 Host。

Agent（Claude Code、Codex、Pi、ACP）都是 Host 的子进程，随 Host 一起退出：运行中的一轮记为 `host_restart`，等待中的请求记为 `expired`。所以重启一次的损失是：

- 正在运行的命令被结束；
- 等待中的权限请求失效；
- Agent 正在调用的 Host 工具失败，例如最长要等 20 分钟的 `delegate_task`。

只由 launchd（`KeepAlive`）或 systemd 直接运行 Host 时，出错也没有退路：新版本启动不了，服务管理器会反复重启这个坏版本，Host 一直不可用，只能手动换回旧版本。

## 参考 T3 Code

T3 Code 也不让运行中的任务跨过更新：它的 Agent 是服务进程的子进程，桌面版更新前的确认框写着“Any running tasks will be interrupted”（T3 Code 仓库的 `apps/web/src/components/desktopUpdate.logic.ts`）。它把力气花在两件事上：

1. **更新本身可以回滚。** 设计见 T3 Code 仓库里讲服务更新的内部说明。
   - launchd 和 systemd 管的是一个稳定的启动器（`apps/server/src/serviceLauncher.ts`），不是服务本身。启动器只用 Node 自带的库，“必须跨服务的各个版本都能工作”。
   - 新版本先以试运行方式启动，准备好之后启动器才正式确认，失败就回到旧版本。
   - 启动器自己的更新在本机手动做。
2. **重启后按严格的规则续接。** 见 `apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts` 和 `RestartContinuation.ts`。

T3 的用户量很大，它选择的是“中断后准确续接”，而不是保住进程，说明这条路在实际使用中够用。

## 设计

### 一、启动器：试运行、确认、回滚

- launchd 或 systemd 运行启动器，由启动器运行 Host。启动器只用 Node 自带的库，不引用 Host 的任何代码，和 Host 之间的协议带版本号。它要尽量小，因为它自己的更新要等空闲才能做。
- 运行时按版本放在 `runtime/versions/<版本>/`。安装依赖和预检在暂存目录里完成，完成后放进这个目录，之后不再改动。保留最近几个版本，回滚就是切回旧的目录。
- 一次更新的过程：
  1. App 或命令行发起更新，Host 收到后通过 IPC 请启动器更新。Host 不替换自己。
  2. 启动器把“待更新”写进状态文件：写到同一目录下的临时文件，再替换原文件，并同步到磁盘。状态文件无效时停止启动，不去猜该启动哪个版本。
  3. 启动器请旧 Host 正常关闭。走现有的关闭流程：能脱离的会话留下来，其余轮次记为 `host_restart`，续接的意图写进任务表。
  4. 启动器以试运行方式启动新版本。新 Host 打开数据库、加载扩展、监听端口，然后停在一道闸门前，报告“准备好了”。这时还不运行任务、不发续接。
  5. 启动器把新版本记为当前版本，回复“已确认”。新 Host 打开闸门，开始运行任务、续接被中断的轮次。慢的 Agent 不影响 Host 就绪。
  6. 试运行中途退出或超时，启动器结束它，回到旧版本，旧版本照常续接。
  7. `hello` 带上最近一次更新的编号、目标版本和结果。客户端重新连接后按编号核对；单凭“重新连上了”，区分不出更新成功和已回滚。
- 旧 Host 停下后，试运行才启动，两个进程不会同时占用端口。
- 数据库：记录存在 `data` 列的 JSON 里，加字段不需要迁移，表结构很少变。只有新版本带了表结构迁移（`store/database.ts` 的 `MIGRATIONS` 变长）时，才在试运行前备份 SQLite 的主文件、WAL 和共享内存文件，并先确认磁盘放得下（在停止旧 Host 之前确认，放不下就拒绝这次更新，Host 不停）；回滚时恢复备份。
- 启动器自己的更新：在本机重新运行安装脚本，这时才需要等空闲。新版本要求更新的启动器协议时，预检拒绝这次更新，并说明需要先更新启动器。
- 部署：Mac 的 LaunchAgent 与 Linux 的 systemd 都运行启动器。

### 二、重启后的续接

续接是 automation 扩展的功能，由设置“Host 重启后自动继续”控制。规则：

- 只续接这一次关闭打断的轮次：记为 `host_restart`，而且原生会话还在、编号对得上。
- 等你回答的轮次不续接。关闭时有待回答的权限、计划确认或提问，就留给你回来处理；不等回答的提问（`asMessage`）不算。
- 排队的消息不抢先：等被续接的那一轮结束后，再照常开始。
- 子代理：子对话按自己的对话续接，按原来的发送者续接，所以续接的一轮结束后，结果照常交还给父对话。父对话里等待 `delegate_task` 的那次调用已经断开，父对话的续接说明里写明哪些子代理的结果会在之后送到。
- 后台工作：一轮虽然已经结束，但它的后台工作（例如转到后台的 Claude 子代理）被这次关闭打断了，也唤醒它，说明哪些后台工作不会再送回结果。之后又有过别的一轮也照样说明：对话忙就等它空下来，留给你处理的等你处理完；你之后停止过对话、归档了对话或关掉了自动继续，就不再说。
- 次数：同一轮连续续接最多 3 次，防止一个会让 Host 崩溃的轮次无限循环。
- 去重：续接消息的请求编号由任务的唯一键决定，重试不会重复发送。

### 关闭的顺序，以及旧进程不和新的同时工作

主机被强制结束时，Agent 不一定跟着退出：Claude Code 会把手上的一轮做完，要一两分钟（2026-12-12 实测）。这时新主机已经续接了同一个会话，两个进程做同一件事。那天的起因是关闭卡住：主机先让客户端断开，再等替别的主机运行的 Claude Code 结束，这两秒里客户端又连了上来，没有人再去断开它们，直到启动器一分钟后强制结束主机。

- **关闭**（`Host/src/app.ts` 的 `close`）：先停止接受新连接、告诉客户端要走了、不再回答别的主机，同时停任务、关各对话的 Agent 和替别的主机运行的 Claude Code，之后才断开剩下的连接、停扩展。每一步最多 5 秒，没做完的记一条 `host.close.step.failed`，接着做下一步。关闭途中不再开始新的一轮，排队的消息留在队列里。
- **旧进程**（`Host/src/agents/processes.ts`）：对话用的每个 Agent 进程都记在数据目录的 `agent-processes/<进程号>` 里，写着它是什么时候启动的，退出时删掉。主机启动时，在开始接受连接之前看上次留下的记录：进程还在、启动时间也一致的，先请它结束，3 秒不退就强制结束；启动时间不同的是别的程序用了同一个编号，不动它。放在主机而不是启动器里，是因为启动器只有重新安装时才更新。
- **借用这台 Claude Code 的对话**：被借用的主机停下时不告诉那边会话是怎么结束的，那边的一轮照常等着。它回来后，那边按自己重启时的同一套规则处理这一个对话（`transitions.endUnfinished`，只管一个对话）：运行中的一轮记为 `host_restart` 并续接，用户点过停止的按停止结束，等用户回答的留给用户，还在后台的工作说明断了再唤醒。重新打开会话之前，先等上一个进程结束。
- **还没交给 Claude Code 的消息**：在被借用的主机关闭途中发出的，等它回来后照原文连附件交给新的会话，不另起一轮。等的时候停止、切换模型、归档都不受影响；停止后这条消息没有算作 Agent 看过（`seenPosition` 不动），下一轮会补给它。从主机收到消息算起最多等 45 秒（`HAND_OVER_MS`）：到时这一轮明确失败，消息不会再自己发出去。App 等一分钟就把原文还给用户，晚于那时再发出去，同一件事会做两遍。插话进运行中的一轮时遇到重启，改成排队，等续接的一轮结束再发。
- **主机之间的消息**：主机一开始关闭，就不再处理也不回答别的主机的调用（`Machines.leave`）；因为正在关闭而失败的也不回答。对方一直等到它回来，知道它重启过，再用同一个编号重发，收过的不会收第二次：消息一登记进对话就存下回执，不等 Agent 收下。登记了、但主机关闭时还没交给 Agent 的，别的对话和扩展发来的放回队列，下次启动照原文开始；用户发的按失败处理，因为 App 断线时已经把原文还给了用户。以前是回一个错误，对方就把回答丢掉了，而“已发给”那一行已经标成收到回答（2026-12-12）。
- **等结果的一方**（`Host/src/core/cut-turns.ts`）：本机的对话、别的主机上的对话、父对话等子代理，用同一处判断。被打断的轮次先不回答，和它自己的那项续接任务（`continuesTurn`）绑在一起：真的续接了，由续接的那一轮回答；任务被跳过、取消，或者没有任务（等用户回答、关掉了自动继续、连续 3 次、对话归档或删除），就用 `turnAbandoned` 告诉发起方没有完成。对话里别的待办不算数，用户另外问的问题也不当成原任务的结果。名单存在数据库里，主机关闭途中不通知，由下一次启动通知。
- **恢复后先来的通知**：重启时有命令在后台运行的 Claude Code 会话，恢复后先单独处理“命令被终止”的通知，不调用模型就给出一个结束信号（`result`，来源 `origin` 是 `task-notification`，步骤数为 0；2.1.345，2026-12-12 实测），几秒后才处理续接的消息。`ClaudeSession` 用 `command_lifecycle` 看自己的消息有没有开始处理，没开始就不把这种信号当成这一轮的结束；这时点停止，会先把排队的消息撤回。以前续接的一轮空着结束，发起方收到“没有回答”，真正的工作在没人等的一轮里做完。
- **后台工作做完之前又问了一句**：等后台结果的发起方一直留在名单里（`relay/answers.ts` 的 `carried`），中间那一轮的回答不算给它们的。后台做完后 Agent 自己开的一轮照常回答；后台在中间那一轮里就做完了、15 秒内 Agent 没有自己再开一轮的，`backgroundEnded` 告诉发起方已经结束，附上最近的回答。子代理同样。
- **验证**：`node --disable-warning=ExperimentalWarning Host/scripts/restart-e2e.ts [Agent…]`，用真实的启动器和 Agent，在各家都运行着长命令时更新主机、再强制结束主机，每秒数十次，看每个对话有几个进程。`Host/scripts/borrowed-restart-e2e.ts` 用真实的 Claude Code 走一遍借用它的对话：运行中、等授权、刚点停止、后台子代理工作时重启被借用的主机，关闭途中再发一条带图的消息、送回一条回答。`Host/test/shutdown.test.ts` 防的是那天的卡住和留下的进程，`test/borrowed-restart.test.ts` 防借用的对话处理得和本机重启不一样，`test/cross-machine.test.ts` 的最后一项防关闭途中丢回答，`test/cut-turns.test.ts` 防发起方永远等不到回答，`test/background-answers.test.ts` 防后台的结果送不到发起方。`Host/scripts/waiting-e2e.ts` 用真实的 Claude Code 走一遍等后台结果的发起方：中间插一句、重启、续接后马上停止。

### 三、以后再考虑：每个会话的保持进程

用上面两步运行一段时间后，如果“中断后续接”的损失仍然明显（例如长时间的测试或构建经常被打断重来），再做这一步。

- 每个 Agent 进程由一个很小的保持进程启动，保持进程拿着它的输入输出，把输出按序号写进记录。
- Host 通过本机的 socket 连上来，从某个序号开始补读。
- 保持进程不认识任何 Agent 的协议，以脱离的方式启动，Host 停止时不会被带走。
- 更新保持进程时，新会话用新版本，旧会话用旧版本跑完；协议只加字段，连接时报版本号。
- Codex 一台主机共用一个 app-server，它的保持进程要等 Codex 没有运行中的轮次时再换版本。
- Claude SDK 要先实测：SDK 允许自己提供进程（`spawnClaudeCodeProcess`），但新 Host 的 SDK 没法接管一个正在运行的进程。设想是剩下的这一轮由 Host 直接读输出的 JSON 行，权限这类控制请求自己回答；下一轮再正常用 SDK 续接。

## 实现：启动器

| 文件 | 作用 |
|---|---|
| `Host/launcher/launcher.ts` | 启动器。单个文件，只用 Node 自带的库，不引用 Host 的代码；协议版本 `LAUNCHER_PROTOCOL = 2`（协议 2 加了 `adopt`） |
| `Host/scripts/stage-runtime.ts` | 暂存一个版本：`--source <Host 源码目录> --root <运行时根目录>`，stdout 只有一行版本名，进度与错误写到 stderr |
| `Host/src/server/updates.ts` | Host 一侧：报告“准备好了”并等待确认（闸门）、`host.update`、`hello.update` |
| `Host/scripts/install-launch-agent.sh`、`install-systemd.sh` | 安装启动器 |
| `Host/test/launcher.test.ts`、`test/updates.test.ts`、`scripts/update-e2e.ts` | 启动器（用按协议写的假 Host 进程）、闸门、端到端；临时的运行时和启动器在 `scripts/e2e-launcher.ts`，和 `restart-e2e.ts` 共用 |

### 目录布局

```
<运行时根目录>/                Mac：~/Library/Application Support/<Host 文件夹>/runtime
                              Linux：~/.local/share/orzen-host/runtime
  launcher/launcher.ts        launchd 与 systemd 运行的启动器，只由安装脚本替换
  launcher/package.json       写着 "type": "module"，安装时写入；之前装的由 Host 启动时补上
  state.json                  状态文件
  versions/<版本>/             完整的运行时：src、bin、scripts、launcher、skills、node_modules、package.json、
                              package-lock.json、build.json、schema.json、.install-complete
  backups/<更新编号>/          表结构变化的更新在试运行期间的数据库备份
  .staging-*/                 正在暂存的版本（6 小时以上没有完成的，下次暂存时删除）
```

版本名是 `YYYYMMDD-HHMMSS-<短提交号>`（本机时间），源码有未提交的改动时提交号后加 `+`，源码不在 git 里时为 `local`。版本目录放好之后不再改动。保留当前版本和 `previous` 里最近 1 个（更新失败时回到的是更新前的版本，不靠 `previous`），其余在下一次确认时删除，回滚掉的版本目录也在那时删除；这个数在启动器里，启动器重新安装后才生效。每个版本带一份完整的 `node_modules`（约 65 MB）。

### 状态文件

```json
{
  "current": "20261029-150914-f7a6399",
  "previous": ["20261029-150913-f7a6399"],
  "update": null,
  "last": { "id": "…", "from": "20261029-150913-f7a6399", "to": "20261029-150914-f7a6399", "result": "committed", "at": "2026-10-29T07:09:15.000Z" }
}
```

- `current`：要启动的版本。只在新版本试运行成功后才改，所以试运行中途出了任何问题，`current` 都还是旧版本。
- `previous`：之前的版本，最近的在前，最多 1 个。
- `update`：进行中的更新 `{id, from, to, status, startedAt}`，`status` 为 `stopping`（正在停止旧 Host）或 `trial`（新版本试运行中）；没有进行中的更新时为 `null`。
- `last`：最近一次更新的结果 `{id, from, to, result, reason?, at}`，`result` 为 `committed`、`rolled-back` 或 `refused`。`hello.update` 就是它。

写入时先写到同一目录的临时文件并同步到磁盘，再替换原文件，最后同步目录。状态文件不存在或无效时，启动器不启动 Host，写一行 `launcher.state.failed` 日志，退出码 78；launchd 与 systemd 会反复重启它，直到状态文件修好或重新运行安装脚本。

### 启动器与 Host 之间的消息

启动器用 Node 的 IPC 运行 `versions/<版本>/bin/orzen-host`（标准输入输出继承，第 4 个是 IPC；`bin/orzen-host` 用 `exec` 启动 node，IPC 能穿过它），环境变量加 `ORZEN_LAUNCHER_STATE`（状态文件的路径）与 `ORZEN_LAUNCHER_PROTOCOL`（启动器的协议版本）。Host 有 `process.send` 且有这两个变量时，认为自己由启动器运行。

| 方向 | 消息 | 含义 |
|---|---|---|
| Host → 启动器 | `{type: "prepared", version}` | 数据库已打开、扩展已加载、端口已监听，停在闸门前；`version` 是它所在的版本目录名 |
| 启动器 → Host | `{type: "commit"}` | 状态已写好，Host 打开闸门，运行任务 |
| Host → 启动器 | `{type: "update", id, version}` | 请切换到已暂存的版本 |
| 启动器 → Host | `{type: "update-accepted", id}` | 已接受，接着给 Host 发 SIGTERM |
| 启动器 → Host | `{type: "update-refused", id, reason}` | 拒绝，`reason` 是中文说明 |
| Host → 启动器 | `{type: "adopt", id, version}` | 协议 2：Host 已换上这个版本的扩展，内核与它运行的相同，请记为当前版本，不重启 |
| 启动器 → Host | `{type: "adopt-accepted", id}` / `{type: "adopt-refused", id, reason}` | 已记下（`current` 改为它，`last` 带 `hot: true`，不再保留的版本已删除），或拒绝（表结构不同、版本不完整、有更新在进行） |

- 每次启动都经过“准备好了 → 已确认”，包括开机和崩溃后重启。等待的时限默认 3 分钟，`--prepared-timeout <秒>` 可改。普通启动超时，启动器结束它再按退避重启。
- 闸门打开之前，HTTP 与 WebSocket 一律回 503，`/healthz` 回 503 和 `{"status": "starting", …}`。没有启动器时（测试、直接运行的 Host）不经过闸门。
- 确认之后 Host 退出（崩溃），启动器按 1、2、4…最多 30 秒的间隔重启它；Host 运行满 60 秒后再退出，间隔回到 1 秒。
- 启动器收到 SIGTERM 或 SIGINT 时转给 Host，等它按现有流程关闭，最多 60 秒，之后 SIGKILL，再退出。因此 LaunchAgent 设了 `ExitTimeOut` 90 秒（launchd 默认 20 秒），systemd 的 `TimeoutStopSec` 为 90 秒。
- IPC 断开（启动器没了）时，Host 正常关闭。

### 一次更新的步骤

1. 客户端调用 `host.update`（任何已认证的连接都可以）。来源只来自配置 `ORZEN_UPDATE_SOURCE`（安装脚本设为仓库的 `Host/`），不接受客户端给的路径。没有启动器或没有来源时报 `unsupported`，已有更新在进行时报 `busy`。立即返回 `{id}`。
2. Host 在后台运行自己版本里的 `scripts/stage-runtime.ts`：把 `src`、`bin`、`scripts`、`launcher`、`package.json`、`package-lock.json`、`.npmrc` 复制到 `.staging-*`，写 `build.json`，在暂存目录里运行 `npm ci --omit=dev --omit=optional`（不在源码目录里安装），预检（在暂存目录里加载 `src/app.ts`、`src/config.ts`、各适配器的 `driver.ts` 和各内置扩展的入口），写 `schema.json`（`store/database.ts` 的 `SCHEMA_VERSION`，即迁移数，由暂存的代码自己给出），全部成功后改名为 `versions/<版本>/` 并写 `.install-complete`。这段时间 Host 照常服务；`host.updateStatus` 返回 `staging` 和当前步骤（复制源码、安装依赖、预检）。失败时删掉暂存目录，状态为 `failed`，`error` 是原因。
3. Host 发 `update`，状态变为 `switching`。启动器检查：版本目录完整；目标 `package.json` 的 `orzen.launcherProtocol`（没有时按 1）不大于自己的协议，否则说明要先在本机重新运行安装脚本更新启动器；表结构变化时，磁盘放得下备份（数据库三个文件大小的 1.1 倍再加 64 MB）。不通过就回 `update-refused`，`last` 记为 `refused`，Host 不停止。
4. 通过后把 `update` 写成 `stopping`，回 `update-accepted`，给旧 Host 发 SIGTERM，等它按现有的关闭流程退出（先结束运行中的轮次，见 `app.ts` 的 `close`）。
5. 两个版本的 `schema.json` 不同（或当前版本没有这个文件）时，备份数据目录里的 `host.sqlite`、`host.sqlite-wal`、`host.sqlite-shm`。数据目录取 `ORZEN_DATA_DIR`，没有时与 `src/config.ts` 的默认值相同。macOS 用 `cp -c`（APFS 上是克隆，快，几乎不占空间），Linux 用 `cp --reflink=auto`，都不行时完整复制；先写到 `backups/<编号>.partial`，完整后才改名，所以只有完整的备份会被用来恢复。备份失败就按回滚处理。
6. 状态改为 `trial`，启动新版本，等它报告“准备好了”。
7. 收到 `prepared`：`current` 改为新版本，`previous` 前面加上旧版本，`update` 清空，`last` 记为 `committed`；删除备份与多余的版本目录；回 `commit`。新 Host 打开闸门，运行任务（被中断的轮次照常由 automation 续接）。
8. 试运行在准备好之前退出或超时：结束它；有备份就恢复（备份里没有的 WAL 与共享内存文件删掉，否则 SQLite 会把试运行写的内容重放进恢复后的数据库）；`last` 记为 `rolled-back`，`reason` 写明退出码或超时；启动旧版本。
9. 启动器自己在 `stopping` 或 `trial` 状态下启动（上次在更新中途退出），按回滚处理：恢复备份，`last` 记为 `rolled-back`（原因“启动器在更新中途退出”），启动 `current`。恢复中途再次退出时，下次启动重新恢复，备份在结果写好之后才删除。

客户端在连接断开后重新连接，`hello.update.id` 等于 `host.update` 返回的编号时，按 `result` 区分成功、回滚与拒绝。`hello.updates` 表示这台 Host 能否这样更新（由启动器运行，且配置了更新来源）。

实测（`scripts/update-e2e.ts`，本机 npm 缓存里已有依赖）：从发起到重新连上约 1.7 秒，其中连不上约 0.5 秒；坏版本加了一张表并在准备好之前出错，启动器先备份数据库，回滚后表结构恢复为更新前的 2。

### 只改了扩展的更新

只改了扩展的版本不重启 Host，正在运行的对话不受影响。

1. 暂存照常完成后，Host 比较新版本与它正在运行的版本：除 `src/extensions/` 以外的 `src`、`bin`、`scripts`、`launcher`、`package.json`、`package-lock.json`、`.npmrc`、`tunnel`、`schema.json` 逐个文件按内容比较（`sameKernel`）。全部相同，且启动器的协议是 2 以上时，不重启；否则照常切换。
2. 状态为 `switching`，步骤“换上新的扩展”。Host 扫描新版本的 `src/extensions/`，内容变了的扩展、新增的扩展从新版本的目录加载，删掉的卸载，没变的照常运行（见 [extensions.md](extensions.md) 的“不重启 Host 的增删与重新加载”）。新版本的扩展引用的 `contracts/` 等内核文件改为指向正在运行的那份（加载钩子），所以 `HostError` 等仍是同一个类，内核也确实相同。
3. 有扩展加载失败，换回原来的那些，这次更新失败（`failed`，说明是哪个扩展），启动器的状态不变。
4. 都加载成功后发 `adopt`。启动器把它记为当前版本，`previous` 前面加上原来的，`last` 记为 `committed` 并带 `hot: true`。Host 运行的代码所在的版本目录在它运行期间不删（清理时额外保留）。以后重启或崩溃，启动器启动的就是这个新版本。
5. Host 的版本号改为新版本的，推送 `{"type": "host", …}`；`host.updateStatus` 返回 `done` 和 `outcome`。App 不断开连接，直接显示“已更新到 …，只换了扩展，没有重启”。

前提：这台主机的启动器是协议 2。协议 1 的启动器收到这样的版本时照常切换；重新运行安装脚本即可换上新的启动器（这一次会重启 Host）。

实测（`scripts/update-e2e.ts` 与 Mac App）：只改了 titles 扩展说明的版本，从点“更新 Host”到显示结果约 2.3 秒，连接不断，启动器没有启动新进程；接着改了内核的版本照常切换，连不上约 0.5 秒；坏版本照常回滚。

### Mac App 换掉以后的重新启动

Mac App 自带的主机，App 被更新换掉后，除了 Host 进程还要整个重新启动 `OrZen Host.app`，否则 macOS 会拒绝它读“文稿”等文件夹。新版本的主机在启动器确认之后、开始服务之前做这件事，和更新合成一次，见 [host-in-app.md](host-in-app.md#app-换掉以后)。

### 手动回滚

1. 停止服务：Mac `launchctl bootout gui/$(id -u)/<Host 标识>`；Linux `systemctl --user stop orzen-host`。
2. 把 `current` 换成要回去的版本：`node --disable-warning=ExperimentalWarning <根目录>/launcher/launcher.ts --root <根目录> --install <版本>`。它确认 `versions/<版本>/.install-complete` 存在，把原来的 `current` 放进 `previous`，再写状态文件。也可以直接编辑 `state.json`。
3. 启动服务：Mac `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<Host 标识>.plist`；Linux `systemctl --user start orzen-host`。

数据库备份只在一次更新的试运行期间存在。手动回到表结构更旧的版本时，数据库里已经有新版本的迁移；旧版本打开数据库时不会撤销它们（`user_version` 已经大于它的迁移数，什么也不做），只加索引或字段的迁移不影响旧版本读取。

### 安装

- `install-launch-agent.sh` 与 `install-systemd.sh`：用仓库里的 `scripts/stage-runtime.ts` 暂存一个版本（这时旧 Host 照常运行），停止服务，把暂存版本里的 `launcher/launcher.ts` 复制到 `<根目录>/launcher/`，用暂存版本里那份启动器的 `--install` 写状态文件和 `<根目录>/launcher/package.json`，再启动服务。Mac App 首次安装、`install-synology.sh` 和“添加主机”用的 `install-systemd.sh` 都一样。

  `launcher/package.json` 不能省：Node 按离文件最近的 package.json 决定 `.ts` 是 ES 模块还是 CommonJS，没有它就一直往上找。运行时根目录在家目录下面，家目录里有 `npm init` 写的 package.json 时（新版 npm 默认写 `"type": "commonjs"`），启动器会被当成 CommonJS 载入，报“Cannot use import statement outside a module”，Host 装不上也起不来。版本文件夹里有自己的 package.json，不受影响；`--install` 也因此用版本里那份启动器运行。LaunchAgent 的 `ProgramArguments` 是 `OrZen Host.app` 的程序、node、启动器与 `--root`（App 先构建好，旧 Host 停止后才换进去；原因见 [host.md](host.md) 的“系统权限”），环境变量加 `ORZEN_UPDATE_SOURCE=<仓库的 Host 目录>`，其余不变。
- 安装脚本仍会停止 Host。启动器自己的更新只能这样做。

### 已知的问题

- `ORZEN_UPDATE_SOURCE` 指向仓库的工作目录，暂存的是它当时的内容，包括未提交的改动（版本名带 `+`）。

## App 里的更新入口

有没有新版本按版本比较：每台 Host 在 `hello.latest`（和 `host.latest`）里报它自己的更新来源所在的提交（`{commit, date}`，取法同版本号：`build.json`，没有时是源码目录的提交，有未提交的改动加 `+`）；从别的主机取版本的 Host 没有来源，报 `null`。App 以这台 Mac 的 Host 报的为准（没有时取别的主机报的），一台 Host 能更新（`hello.updates`）而运行的版本号里的提交和它不同，才算落后（`HostModel.isBehind`）；版本号里没有提交的也算落后，更新之后就有了。落后而能从这里更新的 Host 让侧栏的齿轮出现小圆点。

另一台 Mac 上由 OrZen 安装的 Host，更新来源是那台 Mac 的 OrZen 带的那一份：那边的 OrZen 没更新，点“更新”只会把同一个版本重新装一遍（2026-12-12，用户的两台 Mac 先更新了一台，另一台的“更新”怎么点提示都不消失）。这样的 Host（`HostModel.waitsForItsApp`）不给“更新”，写“需要在那台 Mac 上更新 OrZen”，不计入“全部更新”和齿轮的圆点。判断方法：

- 主机是 Mac，来源不是源码目录。来源是源码目录时 `latest` 带 `checkout: true`（2026-12-12 起）。
- 报了来源的：来源的提交就是它正在运行的提交。
- 没有报来源的（2026-12-03 以前的 Host）：点之前看不出来，照常给“更新”；最近一次更新前后的提交相同（版本名的最后一段，`UpdateOutcome.broughtNothing`），就改为这句话，不显示“已更新到”。

那台 Mac 先更新、这台还没更新时，它运行的版本日期比这台报的新，不算落后。没有自己来源的服务器和源码目录装的主机不受这些影响。

手机上不能更新 Host，缺少 App 要用的方法时直接写去哪里更新：另一台 Mac 的写“需要在那台 Mac 上更新 OrZen”，其余写“需要在 Mac 的 OrZen 中更新”。

Mac 设置 › 设备与连接，最上面一张卡片列出有新版本的：App 自己（见 [host-in-app.md](host-in-app.md#更新)）、每台落后的主机（“Host 有新版本”与“更新”），以及有新版本的 Agent；不止一项时最后一行“全部更新”一起更新（别的主机先，这台 Mac 最后）。展开一台主机，Host 一行也只在它落后时有“更新”。打开这一页和点“检查更新”时，各台重新报一次来源的提交。更新中显示正在准备新版本（复制源码、安装依赖、预检）、等对话结束或正在切换，Host 回来后显示已更新到哪个版本，或回滚的原因。一台主机三分钟没有这次更新的消息（断网、关机，或回来后查不到这次更新），显示“没有收到更新结果”，“全部更新”不再等它、接着更新这台 Mac；它以后连上时报出这次更新的结果，照常显示。

### 在 App 里验证“全部更新”

改到 App 里的更新（更新卡片、“全部更新”的顺序、跟进一次更新的方式）时，用 `scripts/update-hosts.sh` 走一遍，不更新任何真实的主机：

- `scripts/update-hosts.sh start [远端的方式] [准备秒数]`：在这个工作树的 Host 上开两台临时主机（数据在系统临时目录的 `orzen-update-hosts/`，令牌 `test`），“本机测试”当作这台 Mac 的、“远端测试”当作另一台；每台前面一个替身（`Host/test/fake-update.mjs`），说自己能更新、落后于新版本，再打开测试副本连上两个替身。设置 › 设备与连接 里就有两台“Host 有新版本”和“全部更新”。
- 替身怎么演这次更新：`normal` 准备给定的秒数（默认 3），离开 6 秒去切换，回来时在新版本上、报出这次更新已完成；`drop` 开始更新 4 秒后断开、再也不回来（断网或关机）；`updated` 一开始就在新版本上、报出已完成（`drop` 之后重新连上）；`nocommit` 和 `normal` 一样，只是更新前的版本没有提交号（“2.0.0-dev”，2026-12-09 之前用一行命令装的服务器），应当照样列为需要更新；`same` 是还在用 OrZen 0.1 的另一台 Mac，不报来源，更新完还是原来的版本；`carried` 是 OrZen 比这台旧的另一台 Mac，报的来源就是它正在运行的版本，一开始就应当没有“更新”。本机的替身总是 `normal`。`scripts/update-hosts.sh remote <方式> [秒数]` 换掉远端的替身，例如先 `start drop`，看完再 `remote updated` 让它回来。
- `scripts/update-hosts.sh log` 列出两个替身收到更新请求、离开和回来的时间：“全部更新”时本机的 `host.update` 应当在远端回来之后（`drop` 时在远端最后一次消息三分钟后）。
- 临时主机关掉了 Agent 的更新，替身也拒绝它，所以“全部更新”不会顺带给这台 Mac 装 Agent。
- 用完 `scripts/update-hosts.sh stop`：按记下的进程号停掉主机和替身、删掉数据、退出测试副本。

### 改了内核的更新等对话结束

只改了扩展的版本照旧不重启，直接换上。要重启的版本暂存完之后，Host 先等它上面正在运行的轮次都结束（`store.runningTurns()`，每 2 秒看一次），这期间照常服务，状态是 `staging`、步骤“等 N 个对话结束”；都结束了再请启动器切换。最多等 10 分钟，到时还有在跑的就照常切换，被打断的轮次照常由 automation 续接。等的是轮次，不是整台主机空闲：一直有对话在跑的主机（例如几个角色轮流工作的项目）最多晚 10 分钟。
