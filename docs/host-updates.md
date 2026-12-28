# Host 的更新

管 Host 怎样换到新版本：启动器、试运行与回滚、重启后的续接、关闭的顺序、App 里的更新入口。改 `Host/launcher/`、`Host/src/server/updates.ts`、`Host/scripts/stage-runtime.ts`、安装脚本、关闭与续接、更新卡片之前先读；改了其中的步骤、时限、状态文件或消息，要同时更新这份。各端 App 的更新见 [host-in-app.md](host-in-app.md#更新)。

## 做法与理由

Host 上总有对话在运行，等它完全空闲再更新不现实。Agent 都是 Host 的子进程，随 Host 一起退出，所以一次重启的损失是：正在运行的命令被结束、等待中的权限请求失效、Agent 正在调用的 Host 工具失败。

做法参考 T3 Code：它也不让运行中的任务跨过更新，而是保证更新可以回滚、重启后按严格的规则续接，用户量很大，说明这条路够用。

- **可以回滚。** 只由 launchd 或 systemd 直接运行 Host 时，新版本启动不了，服务管理器会反复重启这个坏版本。所以它们运行的是一个稳定的启动器，由启动器试运行新版本，准备好了才确认，失败就回到旧版本。
- **准确续接。** 被打断的轮次由 automation 扩展续接。
- **少打断。** 只改了扩展的版本不重启；要重启的先等正在运行的对话结束，最多 10 分钟。

更彻底的做法是给每个 Agent 进程配一个很小的保持进程，Host 停止时不被带走。没有做：中断后续接的损失明显（例如长时间的构建经常被打断重来）时再考虑，届时先实测新 Host 的 Claude SDK 能不能接管正在运行的进程。

## 实现

| 文件 | 作用 |
|---|---|
| `Host/launcher/launcher.ts` | 启动器。单个文件，只用 Node 自带的库，不引用 Host 的代码；协议版本 `LAUNCHER_PROTOCOL = 2`（协议 2 加了 `adopt`）。Host 的 `package.json` 里 `orzen.launcherProtocol` 写的是新版本最低需要的协议，不是启动器的版本，现在仍是 1：`adopt` 只用于[只改了扩展的更新](#只改了扩展的更新)，Host 先看启动器的协议，协议 1 的照常切换。新版本离不开更高的协议时才提高它，提高后启动器较旧的主机要先重新运行安装脚本。它自己的更新只能重新运行安装脚本，所以要尽量小 |
| `Host/scripts/stage-runtime.ts` | 暂存一个版本：`--source <Host 源码目录> --root <运行时根目录>`，stdout 只有一行版本名，进度与错误写到 stderr |
| `Host/src/server/updates.ts` | Host 一侧：报告“准备好了”并等待确认（闸门）、`host.update`、`hello.update` |
| `Host/scripts/install-launch-agent.sh`、`install-systemd.sh` | 安装启动器 |

### 目录布局

```
<运行时根目录>/                Mac：~/Library/Application Support/<Host 文件夹>/runtime
                              Linux：~/.local/share/orzen-host/runtime
  launcher/launcher.ts        launchd 与 systemd 运行的启动器，只由安装脚本替换
  launcher/package.json       写着 "type": "module"，安装时写入；没有的由 Host 启动时补上
  state.json                  状态文件
  versions/<版本>/             完整的运行时：源码、脚本、启动器、skills、隧道程序、身份设置、node_modules、
                              build.json、schema.json、.install-complete
  backups/<更新编号>/          表结构变化的更新在试运行期间的数据库备份
  .staging-*/                 正在暂存的版本（6 小时以上没有完成的，下次暂存时删除）
```

版本名是 `YYYYMMDD-HHMMSS-<短提交号>`（本机时间），源码有未提交的改动时提交号后加 `+`，源码不在 git 里时为 `local`。版本目录放好之后不再改动。

保留当前版本和 `previous` 里最近 1 个，其余在下一次确认时删除，回滚掉的也在那时删除。这个数在启动器里，启动器重新安装后才生效。每个版本带一份完整的 `node_modules`（约 65 MB）。

### 状态文件

```json
{
  "current": "20261029-150914-f7a6399",
  "previous": ["20261029-150913-f7a6399"],
  "update": null,
  "last": { "id": "…", "from": "20261029-150913-f7a6399", "to": "20261029-150914-f7a6399", "result": "committed", "at": "2026-10-29T07:09:15.000Z" }
}
```

- `current`：要启动的版本。只在新版本试运行成功后才改，所以试运行中途出了任何问题，它都还是旧版本。
- `previous`：之前的版本，最多 1 个。
- `update`：进行中的更新 `{id, from, to, status, startedAt}`，`status` 为 `stopping`（正在停止旧 Host）或 `trial`（新版本试运行中）；没有时为 `null`。
- `last`：最近一次更新的结果，`result` 为 `committed`、`rolled-back` 或 `refused`，后两种带 `reason`。`hello.update` 就是它。

写入时先写到同一目录的临时文件并同步到磁盘，再替换原文件，最后同步目录。状态文件不存在或无效时，启动器不去猜该启动哪个版本：不启动 Host，记一行 `launcher.state.failed`，退出码 78；launchd 与 systemd 会反复重启它，直到状态文件修好或重新运行安装脚本。

### 启动器与 Host 之间的消息

启动器用 Node 的 IPC 运行 `versions/<版本>/bin/orzen-host`，环境变量加 `ORZEN_LAUNCHER_STATE`（状态文件的路径）与 `ORZEN_LAUNCHER_PROTOCOL`。Host 有 `process.send` 且有这两个变量时，认为自己由启动器运行。

| 方向 | 消息 | 含义 |
|---|---|---|
| Host → 启动器 | `{type: "prepared", version}` | 数据库已打开、扩展已加载、端口已监听，停在闸门前；`version` 是它所在的版本目录名 |
| 启动器 → Host | `{type: "commit"}` | 状态已写好，Host 打开闸门，运行任务 |
| Host → 启动器 | `{type: "update", id, version}` | 请切换到已暂存的版本 |
| 启动器 → Host | `{type: "update-accepted", id}` | 已接受，接着给 Host 发 SIGTERM |
| 启动器 → Host | `{type: "update-refused", id, reason}` | 拒绝，`reason` 是给人看的说明 |
| Host → 启动器 | `{type: "adopt", id, version}` | Host 已换上这个版本的扩展，内核与它运行的相同，请记为当前版本，不重启 |
| 启动器 → Host | `{type: "adopt-accepted", id}` / `{type: "adopt-refused", id, reason}` | 已记下，或拒绝（表结构不同、版本不完整、有更新在进行） |

- 每次启动都经过“准备好了 → 已确认”，包括开机和崩溃后重启。等待的时限默认 3 分钟，`--prepared-timeout <秒>` 可改。普通启动超时，启动器结束它再按退避重启。
- 闸门打开之前，HTTP、WebSocket 和 `/healthz` 一律回 503。没有启动器时（测试、直接运行的 Host）不经过闸门。
- 确认之后 Host 崩溃，启动器按 1、2、4…最多 30 秒的间隔重启它；运行满 60 秒后再退出，间隔回到 1 秒。
- 启动器收到 SIGTERM 或 SIGINT 时转给 Host，最多等 60 秒，之后 SIGKILL，再退出。因此 LaunchAgent 设了 `ExitTimeOut` 90 秒（launchd 默认 20 秒），systemd 的 `TimeoutStopSec` 为 90 秒。
- IPC 断开（启动器没了）时，Host 正常关闭。

### 一次更新的步骤

1. **发起。** 客户端调用 `host.update`，立即得到 `{id}`。来源只来自配置 `ORZEN_UPDATE_SOURCE`（源码目录或 App 里的运行时），不接受客户端给的路径；没有来源的主机从连着的、有来源的主机下载。没有启动器、两种来源都没有时报 `unsupported`，已有更新在进行时报 `busy`。
2. **暂存。** Host 用自己版本里的 `scripts/stage-runtime.ts` 把源码、脚本、启动器、`skills`、隧道程序、身份设置和依赖清单复制到 `.staging-*`，写 `build.json`，在暂存目录里 `npm ci --omit=dev --omit=optional`，预检（加载内核、各适配器和各内置扩展的入口），由暂存的代码自己给出 `schema.json`（迁移数）。全部成功才改名为 `versions/<版本>/` 并写 `.install-complete`，失败就删掉暂存目录、报告原因。这段时间 Host 照常服务。
3. **等对话结束。** 要重启的版本等这台主机上正在运行的轮次都结束，最多 10 分钟，到时还有在跑的就照常切换。等的是轮次，不是整台主机空闲：几个角色轮流工作的项目一直有对话在跑。
4. **检查。** Host 发 `update`。启动器检查版本目录完整；目标 `package.json` 的 `orzen.launcherProtocol` 不大于自己的协议，否则说明要先重新运行安装脚本；表结构变化时，磁盘放得下备份（数据库三个文件大小的 1.1 倍再加 64 MB）。不通过就拒绝，Host 不停止。
5. **停止旧 Host。** 写成 `stopping`，发 SIGTERM，等它按[关闭的顺序](#关闭的顺序)退出。旧 Host 停下后试运行才启动，两个进程不会同时占用端口。
6. **备份。** 两个版本的 `schema.json` 不同（或当前版本没有这个文件）时，备份 `host.sqlite`、`host.sqlite-wal`、`host.sqlite-shm`。macOS 用 `cp -c`（APFS 上是克隆，几乎不占空间），Linux 用 `cp --reflink=auto`，都不行时完整复制。先写到 `backups/<编号>.partial`，完整后才改名，所以只有完整的备份会被用来恢复。备份失败就按回滚处理。
7. **试运行。** 状态改为 `trial`，启动新版本，等它报告“准备好了”。这时它还不运行任务、不发续接。
8. **确认。** `current` 改为新版本，`last` 记为 `committed`，删除备份与多余的版本目录，回 `commit`。新 Host 打开闸门，续接被中断的轮次。慢的 Agent 不影响就绪。
9. **回滚。** 试运行在准备好之前退出或超时：结束它；有备份就恢复，备份里没有的 WAL 与共享内存文件删掉，否则 SQLite 会把试运行写的内容重放进恢复后的数据库；`last` 记为 `rolled-back` 并写明原因；启动旧版本，照常续接。
10. **启动器中途退出。** 启动器在 `stopping` 或 `trial` 状态下启动时，按回滚处理。恢复中途再次退出，下次启动重新恢复，备份在结果写好之后才删除。

客户端重新连接后，用 `hello.update.id` 核对这次更新，按 `result` 区分成功、回滚与拒绝；只看“重新连上了”，分不出成功和已回滚。`hello.updates` 表示这台 Host 能否这样更新。

`ORZEN_UPDATE_SOURCE` 指向仓库的工作目录时，暂存的是它当时的内容，包括未提交的改动（版本名带 `+`）。

实测（`Host/scripts/update-e2e.ts`，npm 缓存里已有依赖）：从发起到重新连上约 1.7 秒，其中连不上约 0.5 秒。

### 从别的主机取新版本

没有来源的主机（服务器、NAS）经主机之间的连接向有来源的主机要一张一次性票据，再用它下载（`GET /v2/update-bundle`：运行时的内容、那台主机系统与架构的隧道程序和提交号）。

- 中途断开时自动再试，一共三次；对方拒绝（4xx）的不再试。
- 一分钟没有数据就放弃，要票据这一步也算。

### 只改了扩展的更新

不重启 Host，正在运行的对话不受影响。前提是这台主机的启动器是协议 2；协议 1 的照常切换。

1. 暂存照常完成后，Host 比较新版本与它正在运行的版本：除 `src/extensions/` 以外的内容逐个文件相同（`sameKernel`），才不重启。
2. 内容变了的和新增的扩展从新版本的目录加载，删掉的卸载，没变的照常运行（见 [extensions.md](extensions.md) 的“不重启 Host 的增删与重新加载”）。新扩展引用的 `contracts/` 等内核文件指向正在运行的那份，所以 `HostError` 等仍是同一个类。
3. 有扩展加载失败，换回原来的那些，这次更新失败并说明是哪个扩展，启动器的状态不变。
4. 都加载成功后发 `adopt`，启动器把它记为当前版本，`last` 带 `hot: true`。Host 运行的代码所在的版本目录在它运行期间不删。以后重启，启动的就是这个新版本。
5. App 不断开连接，显示“已更新到 …，只换了扩展，没有重启”。实测约 2.3 秒。

### Mac App 换掉以后的重新启动

Mac App 自带的主机，App 被更新换掉后，还要整个重新启动 `OrZen Host.app`，否则 macOS 会拒绝它读“文稿”等文件夹。新版本的主机在启动器确认之后、开始服务之前做这件事，和更新合成一次，见 [host-in-app.md](host-in-app.md#app-换掉以后)。

### 手动回滚

1. 停止服务：Mac `launchctl bootout gui/$(id -u)/<Host 标识>`；Linux `systemctl --user stop orzen-host`。
2. 换成要回去的版本：`node --disable-warning=ExperimentalWarning <根目录>/launcher/launcher.ts --root <根目录> --install <版本>`。它确认 `.install-complete` 存在，把原来的 `current` 放进 `previous`，再写状态文件。也可以直接编辑 `state.json`。
3. 启动服务：Mac `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<Host 标识>.plist`；Linux `systemctl --user start orzen-host`。

数据库备份只在一次更新的试运行期间存在。手动回到表结构更旧的版本时，旧版本不会撤销数据库里已有的新迁移（`user_version` 已经大于它的迁移数，什么也不做）；只加索引或字段的迁移不影响旧版本读取。

### 安装

`install-launch-agent.sh`、`install-systemd.sh`、`install-synology.sh` 和 Mac App 首次安装都一样：暂存一个版本（旧 Host 照常运行），停止服务，把暂存版本里的启动器复制到 `<根目录>/launcher/`，用版本里那份启动器的 `--install` 写状态文件和 `launcher/package.json`，再启动服务。所以重新运行安装脚本会停止 Host，更新启动器本身只能这样做；脚本在 `versions/<版本>/scripts/` 里也有。

- **`launcher/package.json` 不能省。** Node 按离文件最近的 package.json 决定 `.ts` 是 ES 模块还是 CommonJS，没有它就一直往上找。家目录里有 `npm init` 写的 package.json 时（新版 npm 默认写 `"type": "commonjs"`），启动器会报“Cannot use import statement outside a module”，Host 装不上也起不来。
- LaunchAgent 运行的是 `OrZen Host.app` 的程序，再由它启动 node 和启动器，原因见 [host.md](host.md) 的“系统权限”。App 先构建好，旧 Host 停止后才换进去。

## 关闭的顺序

主机被强制结束时，Agent 不一定跟着退出：Claude Code 会把手上的一轮做完，要一两分钟（2026-12-12 实测）。这时新主机已经续接了同一个会话，两个进程做同一件事。所以关闭不能卡住，旧进程不能和新的同时工作。

- **关闭**（`Host/src/app.ts` 的 `close`）：先停止接受新连接、告诉客户端要走了、不再回答别的主机；同时停任务、关各对话的 Agent 和替别的主机运行的 Agent；之后才断开剩下的连接、停扩展、关数据库。先断开客户端的话，它们会在等 Agent 结束时又连上来，关闭就卡住了。每一步最多 5 秒，没做完的记一条 `host.close.step.failed`，接着做下一步。途中不再开始新的一轮，排队的消息留在队列里。
- **旧进程**（`Host/src/agents/processes.ts`）：每个 Agent 进程记在数据目录的 `agent-processes/<进程号>` 里，写着启动时间，退出时删掉。主机启动时，在接受连接之前看上次留下的记录：进程还在、启动时间也一致的，先请它结束，3 秒不退就强制结束；启动时间不同的是别的程序用了同一个编号，不动它。放在主机而不是启动器里，因为启动器只有重新安装时才更新。

### 别的主机与等结果的一方

- **借用这台 Agent 的对话：** 主机停下时不告诉那边会话是怎么结束的，那边的一轮照常等着。它回来后，那边按自己重启时的同一套规则处理这一个对话（`transitions.endUnfinished`），重新打开会话之前先等上一个进程结束。
- **还没交给 Agent 的消息：** 在被借用的主机关闭途中发出的，等它回来后照原文连附件交给新的会话。从主机收到消息算起最多等 45 秒（`HAND_OVER_MS`），到时这一轮明确失败，消息不会再自己发出去：App 等一分钟就把原文还给用户，晚于那时再发，同一件事会做两遍。插话进运行中的一轮时遇到重启，改成排队。
- **主机之间的消息：** 主机一开始关闭，就不再处理也不回答别的主机的调用（`Machines.leave`），因为正在关闭而失败的也不回答：回一个错误，对方就把回答丢掉了。对方等到它回来，用同一个编号重发，收过的不会收第二次，消息一登记进对话就存下回执。登记了、但关闭时还没交给 Agent 的，别的对话和扩展发来的放回队列；用户发的按失败处理，因为 App 断线时已经把原文还给了用户。
- **等结果的一方**（`Host/src/core/cut-turns.ts`）：本机的对话、别的主机上的对话、父对话等子代理用同一处判断。被打断的轮次先不回答，和它自己的续接任务（`continuesTurn`）绑在一起：续接了，由续接的那一轮回答；没有续接，用 `turnAbandoned` 告诉发起方没有完成。对话里别的待办和用户另外问的问题不当成原任务的结果。名单存在数据库里，由下一次启动通知。
- **后台工作做完之前又问了一句：** 等后台结果的发起方一直留在名单里（`relay/answers.ts` 的 `carried`），中间那一轮的回答不算给它们的。后台在中间那一轮里就做完了、15 秒内 Agent 没有自己再开一轮的，`backgroundEnded` 告诉发起方已经结束，附上最近的回答。子代理同样。
- **恢复后先来的通知：** 重启时有命令在后台运行的 Claude Code 会话，恢复后先处理“命令被终止”的通知，不调用模型就给出一个结束信号（`result`，`origin` 是 `task-notification`，步骤数为 0；2.1.345，2026-12-12 实测），几秒后才处理续接的消息。`ClaudeSession` 用 `command_lifecycle` 看自己的消息有没有开始处理，没开始就不当成这一轮的结束，否则发起方会收到“没有回答”。

## 重启后的续接

由 automation 扩展的设置“Host 重启后自动继续”控制。

- 只续接这一次关闭打断的轮次（记为 `host_restart`），而且原生会话还在、编号对得上。
- 等你回答的轮次不续接：有待回答的权限、计划确认或提问，就留给你回来处理；不等回答的提问（`asMessage`）不算。
- 排队的消息不抢先：等被续接的那一轮结束后再开始。
- 子对话按原来的发送者续接，结果照常交还给父对话。父对话里等待 `delegate_task` 的那次调用已经断开，它的续接说明写明哪些子代理的结果会在之后送到。
- 一轮已经结束、但它的后台工作被这次关闭打断了，也唤醒它，说明哪些后台工作不会再送回结果。对话忙就等它空下来；你之后停止过对话、归档了对话或关掉了自动继续，就不再说。
- 同一轮连续续接最多 3 次，防止一个会让 Host 崩溃的轮次无限循环。
- 续接消息的请求编号由任务的唯一键决定，重试不会重复发送。

## App 里的更新入口

Mac 设置 › 设备与连接最上面一张卡片列出有新版本的：App 自己、每台落后的主机、有新版本的 Agent（如“Host 2 台 · Codex 3 台”）；不止一项时有“全部更新”。单台主机上的 Host 和 Agent 也可以在它的主机卡片里更新。落后的 Host 让侧栏的齿轮出现小圆点。

- **顺序：** “全部更新”先更新别的主机，都结束后才更新这台 Mac：新版本来自它，更新它也会切断在它上面运行的对话。
- **没有结果：** 一台主机三分钟没有这次更新的消息，显示“没有收到更新结果”，不再等它；以后连上时报出结果，照常显示。
- **怎样算落后**（`HostModel.isBehind`）：每台 Host 在 `hello.latest` 里报自己的更新来源所在的提交，没有来源的报 `null`。App 以这台 Mac 的 Host 报的为准，没有时取别的主机报的；一台能更新的 Host 运行的提交和它不同就算落后，版本号里没有提交的也算。运行的版本日期比这台报的新，不算。
- **另一台 Mac 上由 OrZen 安装的 Host**（`HostModel.waitsForItsApp`）：更新来源是那台 Mac 的 OrZen 带的那一份，那边没更新，点“更新”只会把同一个版本重新装一遍。所以不给“更新”，写“需要在那台 Mac 上更新 OrZen”，不计入“全部更新”和圆点。判断方法：主机是 Mac，来源不是源码目录（源码目录的 `latest` 带 `checkout: true`），来源的提交就是它正在运行的提交；没有报来源的旧 Host，更新前后的提交相同（`UpdateOutcome.broughtNothing`）才改为这句话。
- **手机**不能更新 Host，缺少 App 要用的方法时写去哪里更新。

## 验证

- `Host/test/launcher.test.ts`（用按协议写的假 Host 进程）、`test/updates.test.ts`（闸门、不重启的更新）、`Host/scripts/update-e2e.ts`（端到端，含坏版本改了表结构后的回滚）。
- 关闭与续接：`node --disable-warning=ExperimentalWarning Host/scripts/restart-e2e.ts [Agent…]` 用真实的启动器和 Agent，在长命令运行时更新主机、再强制结束主机，每秒数十次看每个对话有几个进程。`borrowed-restart-e2e.ts` 走一遍借用它的对话，`waiting-e2e.ts` 走一遍等后台结果的发起方。
- 永久测试各防一件事：`shutdown.test.ts` 关闭卡住和留下的进程；`borrowed-restart.test.ts` 借用的对话处理得和本机重启不一样；`cross-machine.test.ts` 的最后一项关闭途中丢回答；`cut-turns.test.ts` 发起方永远等不到回答；`background-answers.test.ts` 后台的结果送不到发起方。

### 在 App 里验证“全部更新”

改到更新卡片、“全部更新”的顺序或跟进一次更新的方式时，用 `scripts/update-hosts.sh` 走一遍，不更新任何真实的主机。

- `scripts/update-hosts.sh start [远端的方式] [准备秒数]`：开两台临时主机（数据在系统临时目录的 `orzen-update-hosts/`，令牌 `test`），“本机测试”当作这台 Mac 的、“远端测试”当作另一台；每台前面一个替身（`Host/test/fake-update.mjs`），说自己能更新、落后于新版本，再打开测试副本连上它们。
- `scripts/update-hosts.sh remote <方式> [秒数]` 换掉远端的演法，例如先 `start drop`，看完再 `remote updated` 让它回来。本机的总是 `normal`。
- `scripts/update-hosts.sh log` 列出两个替身收到更新请求、离开和回来的时间：本机的 `host.update` 应当在远端回来之后（`drop` 时在远端最后一次消息三分钟后）。
- 用完 `scripts/update-hosts.sh stop`。临时主机关掉了 Agent 的更新，替身也拒绝它，所以不会顺带给这台 Mac 装 Agent。

| 方式 | 演的是什么 |
|---|---|
| `normal` | 准备给定的秒数（默认 3），离开 6 秒，回来时在新版本上、报出已完成 |
| `drop` | 开始更新 4 秒后断开，不再回来（断网或关机） |
| `updated` | 一开始就在新版本上、报出已完成（`drop` 之后重新连上） |
| `nocommit` | 同 `normal`，更新前的版本没有提交号，应当照样列为需要更新 |
| `same` | 还在用 OrZen 0.1 的另一台 Mac：不报来源，更新完还是原来的版本 |
| `carried` | OrZen 比这台旧的另一台 Mac：来源就是正在运行的版本，一开始就应当没有“更新” |
