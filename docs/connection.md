# 多台主机的连接与部署

每台主机（Mac、Linux 服务器、群晖这样的 NAS）运行一个 Host，客户端（手机、iPad、Mac 上的 OrZen App）同时连接多台主机。主机和客户端合称你的设备。

## 原则：连接方式与业务分开

Host 不知道自己是通过隧道、局域网还是 SSH 被访问的，它只做两件事：在一个地址上监听，验证令牌。App 为每台主机保存一组地址（路线），按顺序尝试。

远程访问用的 Tailcat 隧道（见“隧道”）只是多一种路线和 Host 旁边的一个进程，不涉及 Host 与对话相关的代码。

## 主机与路线

App 在本机为每台主机保存：

| 字段 | 说明 |
|---|---|
| `hostId` | Host 的固定编号，来自 `hello` |
| `name` | 显示名称，默认用 Host 报告的名字 |
| `routes` | 有序的地址列表，例如 `ws://192.168.1.20:8765`、`tailcat://tunnel/<地址>` |
| 设备令牌 | 存在钥匙串 |

连接规则：

- 按顺序尝试路线，每条最多等 2 秒；第一个完成 `hello` 并且 `hostId` 相同的路线即为当前路线。核对 `hostId` 是为了避免换了网络后，同一个地址连到另一台主机。
- 令牌只交给这台主机：知道 `hostId` 时，先不带令牌请求这条路线的 `/healthz`，编号相同才带令牌连接。别的网络上同样的地址可能是别人的主机（编号可以伪造，所以这挡的是认错，不是有意的攻击）。
- 网络变化（系统网络状态改变、回到前台、连接断开）时重新选择路线。
- 顺序：局域网地址在前，Tailcat 在后。同一个局域网时不进隧道，不绕路。公网上的服务器只有 Tailcat 路线。
- Host 本身不做 TLS。局域网是明文，隧道端到端加密，中继只转发密文。需要开放到公网时，在 Host 前面加带 TLS 的反向代理，Host 不变。

| 从哪里连到哪里 | 同一个局域网 | 不在同一个局域网 |
|---|---|---|
| 客户端 → 路由器后面的主机（Mac、NAS） | 局域网直连 | Tailcat |
| 客户端 → 公网服务器 | 不涉及 | Tailcat |

## 令牌与你的设备

你的所有主机和客户端认同一把共用密钥，不用账号。主机之间、客户端与主机之间都凭这把密钥签的证书认出对方。

- **主令牌**（`ORZEN_TOKEN`）：安装 Host 时生成，只用于安装和把这台主机加入你的设备。Mac App 用它连本机的 Host；添加主机时也用它连上那台主机。有共用密钥的设备用主令牌连上一台还没加入的主机时，自动用共用密钥给它签一张主机证书，并告诉它其余主机在哪里（`machines.enroll`）；界面上叫“加入你的设备”，没有单独的一步。
- **共用密钥与同步**：共用密钥是一把 Ed25519 密钥，由第一台设备生成（Mac 第一次打开时选“这是第一台设备”）。系统钥匙串里两样东西标成可同步，由 iCloud 钥匙串带到同一个 Apple ID 的每台设备：共用密钥，和主机名单（每台主机的编号、名字、路线）。它们放在 Mac 与手机 App 共用的钥匙串分组里。名单由先知道变化的设备写；同步来的名单旧一点也没关系，连上任何一台主机就能取到最新的全部名单（`machines.state`）。
- **设备证书**：每个客户端有自己的钥匙，用共用密钥签一张设备证书 `{kind: "device", deviceId, key, name, platform, issuedAt}`。主机之间认证用的是主机证书（见 [cross-machine-conversations.md](cross-machine-conversations.md)）。
- **证书换令牌**：客户端连一台主机时先 `POST /v2/session` 要一个随机值，用自己的钥匙签上它和主机编号，连同证书再交一次；主机核对证书上共用密钥的签名、证书没被作废、随机值的签名对，然后发给它一个会话令牌（只存摘要）。之后照常用这个令牌连接；令牌失效（主机重装、设备被作废）时再换一次。发送者记录里的 `client` 由 Host 按设备填写。持有证书的设备和主令牌一样能管理设备与扩展：能拿到证书的只有你自己的设备。
- **同一个 Apple ID 的新设备**：共用密钥和主机名单同步过来，打开 App 自己签证书，连上全部主机，一步都不用做。Mac 第一次打开停在选择页时，密钥同步过来就自动跳过这一页。
- **邀请**：没开钥匙串同步的设备只用邀请加入。在 Mac 设置 › 设备与连接里点“添加客户端”，生成邀请链接和二维码。发邀请的 Mac 把共用密钥和主机名单加密后存到连着的每台主机上（`devices.invite`），链接里带解开它的钥匙；主机只认得邀请的编号，解不开内容。链接里只带一台主机（先选有隧道、能从外面连上的，同样的再选常开的服务器）的一条本地路线和一条隧道路线，有隧道时三百多个字符，二维码不密；其余主机在取到的名单里。新设备凭链接向主机领取（`POST /v2/invite`）：十分钟内有效，只交给第一个领取的客户端，主机之间会互相告知。回包丢失时，同一客户端可以向原来受理的主机再取一次。主机重启或换了一台受理主机时，需要重新发送邀请。发邀请的 Mac 关掉不影响领取。加入的设备拿到整把共用密钥，和同步来的一样。
  - Mac 第一次打开时选“用已有设备的邀请加入”，粘贴邀请链接。已经用着的 Mac 打开一个邀请链接时，加入那边的设备，两把共用密钥合成一组（见下）。
  - 手机和 iPad 扫码、粘贴或打开链接加入。已经配好的客户端也可以用设置最下面的“离开设备组”。原主机都连不上，或者客户端只留有旧配对时，先提示，确认“仍然离开”才领取当前邀请。
  - 换组时，客户端先把新密钥、证书与主机名单保存在本机并读回核对，再停用原通知并启用新身份。新身份只存在这台客户端上。已经同步的共用密钥与名单继续供其他设备使用。能连上的旧主机会收到撤销。离线重新加入原组时，同样以邀请名单和已验证的地址开始。重新连上后，由组内主机撤销旧客户端编号。
- **两把共用密钥合成一组（移交）**：密钥按各自的编号存，主机名单也按密钥分开，不会互相覆盖。同一台设备上有两把时（两台设备在同步前各建了一把，或已经用着的 Mac 打开了另一组的邀请），主机名单里主机多的那把留下。要去掉的那把签一句“移交给它”，留下的那把再签一次确认，交给各台主机（`machines.handover`）并在主机之间传。去掉的那把签过的主机证书、设备证书和撤销照样认，已加入的设备不用重新加入。
- **作废**：共用密钥签一条撤销 `{revoked: <编号>}`，主机和客户端用同一种，交给任意一台主机（`machines.revoke`），主机之间互相传，离线的上线后补上。收到的主机作废那台设备的令牌、马上断开它，并把它从设备表里删掉；之后拒绝它靠的是主机之间互相传的撤销名单。Mac 设置 › 设备与连接里，每台主机和每个客户端都有“移除…”。移除一台主机后，它上面的对话留在那台主机上。
- **以前按主机配对的设备**：早先的手机和平板与每台主机分别配对，每台主机给它一个不同的编号。主机在 `hello` 里说出这个令牌属于哪台设备（`device`）；编号和设备自己的不同、而设备有证书时，App 用证书换一个新令牌，同时把旧令牌交上去（`/v2/session` 的 `previous`），换完重连一次。主机先发新令牌、旧的照样能用；设备第一次用新令牌连上来时，才删掉旧编号的记录和它的推送信息，设备重连后按新编号重新申请推送。所以新令牌没存下来就断掉的，下次还能用旧令牌连上，再换一次。没有共用密钥的设备照旧用旧令牌。
- **路线从哪来**：主机自己的路线优先取配置 `ORZEN_ROUTES`；没有配置时，Host 列出本机网卡地址和主机名，不判断哪个网络能到；只监听本机时不列。隧道的地址排在最后。设备连上后会问 `tunnel.status` 和 `machines.state`，把隧道路线和其他主机记下来（也写进同步的名单），所以在家加入后出门也能用。
- **添加主机**：Mac 设置 › 设备与连接 › “添加主机”：新服务器给一行安装命令（见下面的“添加服务器”）；已装好的主机填一条路线和它的主令牌。连上后自动加入你的设备，其他设备自动看到。

## 离线与睡眠

- App 列出所有主机并显示在线状态。离线主机的对话显示本机缓存，可以阅读，不能发送。
- “离线”从一次尝试失败算起，到重新连上为止（`HostModel.isOffline`）。Host 在一分钟内收不到 pong 就断开连接。用着的连接断开后重连期间界面不变、不变暗，发送、停止、回答会等连接恢复（最多 15 秒）；设置里的主机状态仍显示真实的“连接中”。
- 用过的连接断开后，先用刚才那条路线重连，前面的路线（例如家里的局域网地址）由 `tryEarlierRoutes` 在后台试。从第一条重新试的话，不在局域网时每个局域网地址都要先等 3 秒超时。
- 主机之间的连接断开时，Host 记 `machines.disconnected`：谁先放弃（`by`：`no-pong` 或对方关闭的代码）、连接活了多久（`ageS`）、最后一次收到东西距今（`silentS`）、对方还没确认的消息（`unacked`、`unackedBytes`）；Host 经隧道出去的连接（`server/machines/routes.ts`）在路径或状态变化时记 `machines.tunnel`（直连还是中继、往返、丢包、错误）。日志：Mac 在 `~/Library/Logs/OrZen Host/host.log`，Linux 服务器用 `journalctl --user -u orzen-host`。
- **Mac 睡眠**：只在 macOS 加载的扩展 `keep-awake`。有正在运行的一轮，或 30 分钟内有到期的任务时，它通过 `caffeinate -i` 阻止空闲睡眠；全部结束后释放。合上盖子且用电池时系统仍会睡眠，长时间无人值守的任务放到服务器上运行。

## 部署

| 主机 | 运行方式 | 数据目录 | 对外监听 |
|---|---|---|---|
| Mac | LaunchAgent | `~/Library/Application Support/<Host 文件夹>`（身份设置） | `0.0.0.0`，有令牌 |
| Linux 服务器 | systemd 用户服务 | `~/.local/share/orzen-host` | `127.0.0.1`，只经隧道连接 |
| 群晖 | systemd 系统服务 | `/volume1/@root-runtime/orzen-host` | 局域网地址（例如 `192.168.1.30`） |

- 公网上的服务器只监听本机，从外面只经隧道：Host 的连接没有加密。
- Claude Code 可以只装在一台主机上，其他主机的 Host 经下面的“另一台主机上的 Claude Code”使用它。Codex 与 Pi 在需要的主机上安装并登录：Codex（`codex login --device-auth`）、Pi（`/login` 或 `models.json`）。
- 在群晖上运行 Codex 官方安装器要带 `HOME`、`CODEX_HOME`、`CODEX_INSTALL_DIR=/volume1/@root-runtime/bin`、`TMPDIR`、`XDG_CACHE_HOME`，否则会装到系统盘。
- Node：Host 要 22.18 以上。群晖上 Host 用 `/volume1/@root-runtime/node`（链接到带版本的目录），不动套件中心的 Node。
- Linux 服务器：在仓库里运行 `Host/scripts/install-systemd.sh`。它从仓库暂存一个版本到 `~/.local/share/orzen-host/runtime/versions/`，安装运行启动器的 systemd 用户服务 `orzen-host`（启动器再运行 Host，见 [host-updates.md](host-updates.md)）并开启 linger（退出登录后仍运行）；设置在 `~/.config/orzen-host/env`（首次生成，之后不覆盖），主令牌在同目录的 `token`（首次启动时生成，仅本人可读）。
- 群晖：在仓库里以 root 运行 `Host/scripts/install-synology.sh`。用原生服务而不是 Docker：容器里不能使用中更新，也看不到这台主机上已有的 Codex 与 `/volume1` 上的文件。系统分区只剩约 550 MB，所以一切都在 `/volume1/@root-runtime` 下：Host 在 `orzen-host/`（设置与主令牌在 `config/`），服务的家目录是 `home/`、临时目录是 `tmp/`（`/tmp` 是 noexec 的内存盘），只有服务定义在 `/etc/systemd/system`。
- Host 找不到 `SHELL` 环境变量时（systemd 服务里通常没有），用系统记录的登录 shell 读取环境变量，这样 Agent 的 PATH 与终端一致。

### 添加服务器

Mac 设置 › 设备与连接 › 添加主机 › “新服务器”一打开就生成一行命令（完整显示、可以滚动，下面倒数有效期；名称放在命令下面，选填，装好时用它，不填用服务器的系统主机名；这台 Mac 的远程连接没开时先给“打开”，开了之后等隧道连上再生成；过期或失败给“重新生成”），贴到新的 Linux 服务器上执行（以要运行 Host 的用户，通常是 root），装好后 Mac 自动添加它并让它加入你的设备（`Host/src/server/machines/install.ts`、`Host/scripts/install-join.ts`、`OrZenMac/Model/MachineInstall.swift`）。

1. **命令：** Mac 的 Host（有 Host 源码和隧道的那台）用只有你的设备能调用的 `machines.install` 发一张票据，30 分钟内有效、只能装一台。命令下载 Tailcat 官方发行版（GitHub 上的 0.7.0，静态程序，能直接连 OrZen 的隧道地址），开一个本地转发连到 Mac 的 Host，取 `/v2/install/script?t=…` 交给 bash 执行。
2. **安装脚本：** 没有 22.18 以上的 Node 就从 nodejs.org 下载与 Mac 的 Host 同版本的，放进服务的数据目录；凭票据下载安装包（与更新用的同一份，含这台服务器架构的隧道程序）；写设置文件（只监听本机；Mac 的 Host 用的是本机的 Claude Code 时写 `ORZEN_CLAUDE_MACHINE`，作为新服务器没登录自己的 Claude Code 时借用的主机）；运行 `install-systemd.sh` 装成用户服务并开启 linger。
3. **回报：** `install-join.ts` 等新 Host 启动，把它的隧道中继设成和 Mac 相同的，等隧道启动，再把主机编号、名称、隧道路线和主令牌经同一个转发 `POST /v2/install/joined` 交给 Mac 的 Host。脚本最后停掉转发、删掉下载的文件。
4. **添加：** Mac App 每 2 秒问一次 `machines.installStatus`，拿到回报后像“已装好的主机”那样用路线和主令牌添加，连上后自动用共用密钥给它签证书（界面上叫“加入你的设备”，没有单独的一步）。面板关掉就不再等；面板是窗口上的表单，打开时切不了设置页。

**发布页里的 Host 包：** 每个发布带两份 `OrZen-Host-linux-x64.tar.gz`、`OrZen-Host-linux-arm64.tar.gz`，内容和上面安装脚本下载的安装包一样（`Host/scripts/host-package.ts` 从 Mac App 带的 Host 生成）。不经过 Mac 的命令时，可以手动装：服务器上要有 Node.js 22.18 以上和 systemd，解开后以要运行 Host 的用户执行 `bash scripts/install-systemd.sh`，主令牌在 `~/.config/orzen-host/token`。它默认只监听本机；要在局域网里直接连，在 `~/.config/orzen-host/env` 写 `ORZEN_BIND_ADDRESS=0.0.0.0` 后重启服务（`systemctl --user restart orzen-host`），再在 Mac 的“添加主机 › 已装好的主机”里填 `ws://<地址>:8766` 和主令牌。

- `ORZEN_SERVICE`、`ORZEN_PORT` 在同一台服务器上另装一份（测试用）：服务名、设置、数据目录（`ORZEN_DATA_DIR`，写进服务定义）都随服务名分开。两份共用数据目录就会共用主机身份，互相顶替与其他主机的连接。
- 主机之间的每条消息带着发送方这一轮运行的标识，对方见到新标识就从头计数，确认也只认对得上的那一轮（`contracts/remote-channel.ts`）：否则一方以为对方重启、把编号清零，对方其实没有重启，新消息就会被当成已经收到的丢掉。“一分钟没有数据就放弃”也管到要票据这一步（`server/updates.ts`）。

## 升级

- `hello` 返回 Host 的版本和协议版本。版本带上构建它的提交与日期，如 `2.0.0-dev (b022be5, 2026-10-23)`：由暂存脚本写进 `build.json`（Host 有未提交的改动时提交号后面加“+”）。协议版本只在旧 App 无法工作时增加；App 支持当前和上一个协议版本，遇到更旧的 Host 时显示“需要更新”。协议相同但 Host 较旧时（`hello` 的方法列表里有同组的方法、缺 App 用到的那个），侧栏的主机行与设置里的主机卡片也写“需要更新”；整组都没有的是没有启用的扩展，不算。
- 一键更新：Mac 设置 › 设备与连接，有新版本时显示“有新版本”一行（如“Host 2 台 · Codex 3 台”），点“全部更新”更新各台主机的 Host 和有新版本的 Agent。下载新版本中途断开时自动再试，一共三次，对方拒绝（4xx）的不再试；进度显示在步骤里（“下载新版本（3.2 MB，第 2 次）”）。其他主机的 Host 经主机之间的连接向有源码的主机（Mac）要一张一次性票据，再用它下载新版本（`GET /v2/update-bundle`，只带 `src`、`bin`、`scripts`、`launcher`、依赖清单和那台主机的隧道程序，以及提交号），暂存后由启动器试运行，失败时回到旧版本；都结束后才更新这台 Mac，因为新版本来自它，更新它也会切断在它上面运行的对话。单台主机在它的主机卡片里点“更新”。Mac 的 Host 的源码是 `ORZEN_UPDATE_SOURCE`（仓库的 `Host/`），打包的是它现在的内容。单台主机上的 Agent 在主机卡片的版本一栏里更新。启动器本身的更新要重新运行安装脚本（`runtime/versions/<版本>/scripts/` 里有）。

## 数据安全

Host 自己不做备份。Mac 的数据目录在 Time Machine 范围内，但 Time Machine 可能在写入过程中分别复制数据库和 WAL 文件，得到的备份不一定完整；要完整的副本，用 SQLite 的 `VACUUM INTO` 定时生成一份，再交给 Time Machine 或复制到别处。Linux 服务器与 NAS 上的数据目录要自己备份。

## 另一台主机上的 Claude Code

服务器上的对话可以用另一台主机（例如 Mac）上的 Claude Code，改的是服务器上的文件。对话、文件、工具在服务器，Claude Code 的进程、登录、额度和会话记录在 Mac。

```
服务器的 Host                              Mac 的 Host
RemoteDriver（agents/remote/driver.ts）    RemoteRunner（server/remote-runner.ts）
  对话、轮次、权限卡片                         真正的 ClaudeDriver：记录、分支、用量、摘要、写入历史
  MachineTools：Bash Read Write Edit       ←── /v2/remote-mcp ── claude（自己的文件与命令工具关掉）
    Glob Grep 在这台主机运行                   Agent、WebSearch、提问等留在 Mac
       └──── 主机之间的连接（/v2/machines），经隧道 ────┘
```

- **代理驱动：** 借用时 `claude-code` 这个 Agent 走 `RemoteDriver`，转发 `AgentDriver` 的全部方法，所以模型列表、权限模式、命令、额度、分支、删除、压缩摘要、写入历史都和 Mac 上一样，不用单独实现。
- **文件夹：** Claude Code 按文件夹存记录，服务器的路径在 Mac 上不存在，所以每个服务器文件夹对应 Mac 上 `<数据目录>/remote-workspaces/<主机名>/<散列>`（`.orzen-origin` 记着原路径）。Mac 自己列会话时不列这些。模型的环境信息里写的是这个文件夹，所以说明里告诉它实际在哪台主机、哪个目录；项目的 `CLAUDE.md` 由服务器读出来放进说明。用户级的 `CLAUDE.md` 和 Skill 来自 Mac。
- **工具：** Claude Code 自己的文件与命令工具关掉，`machine` 这个 MCP 服务提供同名工具，界面上和原来的工具卡片一样。逐项确认时读取不问、改动要问；自动接受修改时写文件不问；先出计划时只能读。工具搜索关掉，否则它要先搜才能用文件工具。
- **MCP：** Mac 上的 `/v2/remote-mcp/<随机地址>/<服务>` 把 JSON-RPC 原样转给服务器，由服务器调用，所以 OrZen 自己的 MCP 工具（委派、团队等）在服务器一侧运行。stdio 的 MCP 过不来，跳过并记日志。
- **连接：** 走主机之间的连接（`server/machines/`，见 [cross-machine-conversations.md](cross-machine-conversations.md)）：服务器调用 Mac 的 `claude.*`，Mac 调用服务器的 `claude-client.*`（工具调用、事件）。Claude Code 在这里只加载服务器交过来的 MCP 服务（`strictMcpConfig`），这台 Mac 自己的 MCP 不开放给远程会话。`contracts/remote-channel.ts` 给每条消息编号，对方确认前保留，重连后补发并去重，所以断线时 Mac 上这一轮接着做，工具调用的结果连回来后送到。任何一边重启（靠启动编号识别）就算结束，这一轮按 Host 重启处理。服务器离开 30 分钟后，Mac 关掉它的会话。
- **设置：** 每台主机在 Mac 设置“Harness 配置”的 Claude Code 一栏选“使用的主机”：本机，或你的另一台主机；改了马上生效，新开的会话走新选的主机。没有别的主机可选时不显示这一项。没选过时：本机装了 Claude Code 并已登录就用本机的，否则用环境变量 `ORZEN_CLAUDE_MACHINE` 写的主机（名字或 Host 编号），都没有就是本机。每台主机的本机 Claude Code 都可以给别的主机借用。还不认识借用的那台主机（它还没加入你的设备）时，Claude Code 显示不可用，原因写着要在 Mac App 的设置里添加它。
- Mac 休眠或关机时，这些主机上的 Claude Code 显示不可用。
- 验证：`Host/scripts/remote-claude-e2e.ts` 用两个 Host 与真实 Agent。还不支持：后台 Bash（`run_in_background`）、Claude Code 的 `/` 命令里依赖本地文件的部分。

## 隧道

[Tailcat](https://github.com/tailscale/tailcat) 用 Tailscale 的数据面（WireGuard、打洞、DERP 中继），但没有控制面：不要账号，不建虚拟网卡，不占 VPN，不改路由和 DNS，也不开放端口。所以它和其他代理工具（分流 VPN、TUN 模式的代理、路由器的透明代理）都不冲突。

```
App ── 本地端口 ─ 隧道（Tunnel/ 的库）─┬─ 直连 ──────┬─ orzen-tunnel ─ Host
                                      └─ DERP 中继 ─┘
```

- **Host 一侧：** 内置扩展 `tunnel` 在 Host 旁边运行 `orzen-tunnel serve`，把隧道里的连接转给 Host 自己的地址。Host 退出时它跟着退出，它退出时会被重新启动。密钥存在扩展的数据目录，地址因此不变。没有这个程序、或者在设置里关掉时，一切照常。
- **App 一侧：** `OrZenTunnel.xcframework`。`HostConnection` 只知道“这条路线要先打开”（`HostConnection.openTunnel`），拿到 `ws://127.0.0.1:端口` 后和别的路线一样。路线写作 `tailcat://tunnel/<地址>`，手动添加时直接粘贴 `tc…` 也可以。
- **地址：** 含公钥、预共享密钥和中继信息。拿到地址只是能走到 Host 门口，还要 Host 的令牌。换中继会改变地址，连着的设备自动更新；一直连不上它的设备要在设置里重新添加这台主机的隧道路线。
- **选路：** Tailcat 自己按延迟选直连或中继。客户端再测一次：路径是直连时，发 40 个满长的包经隧道回显（`8766`），丢包超过 8% 就再测一次，还是这样就换成只走中继，直到网络变化。连续干净 3 次才算可信，之后每 10 分钟再看一次。直连在 10 分钟内两次测不通（每 15 秒一次的路径检查超时），也换成只走中继：丢包一阵一阵的路径，丢包测量落在两阵之间会显示干净。隧道每 15 秒检查一次路径，连续三次不通就换掉连接重连；但最近 30 秒内还有数据从隧道送到的，检查不通不算：检查要排在正在传的数据后面，忙的时候会超时。原因见下面的实测：经代理的 UDP 能回 ping，但满长的包丢得很厉害。设置里可以直接打开“只走中继”。
- **只走中继：** 实现上是 Tailscale 的调试变量 `TS_DEBUG_ALWAYS_USE_DERP`，只写在 `setRelayOnly` 一处。它对整个进程生效，绑定 UDP 时读取，所以切换时要换掉客户端，隧道里的连接立即断开，App 马上重连。Tailcat 的版本是固定的（`Tunnel/go.mod`），`TestRelayOnlyStaysOnTheRelay` 会发现它失效。
- **中继：** 默认用 Tailcat 的公共中继（有限速，没有可用性保证），第一次启动时挑最近的，写进地址。可以在设置 › 扩展 › tunnel 填自己的，见下。
- **自己的中继：** `scripts/build-tunnel.sh derp` 后，在服务器上运行 `Host/scripts/install-derp.sh <derper> <域名或 IP> [端口] [STUN 端口]`，把它最后打印的一行填进“自己的中继”。用 IP 时是自签证书，指纹写进地址。任何知道地址的人都能经它转发，看不到内容，只消耗流量。
- **构建：** `scripts/build-tunnel.sh` 生成 `Host/tunnel/orzen-tunnel-<系统>-<架构>`（暂存版本时一起带走）和 `Tunnel/dist/OrZenTunnel.xcframework`，都不进 git。需要 Go，构建 App 前缺库时 `dev-app.sh` 会自动构建。Mac 版因此只有 arm64。

## Tailcat 实测

在真实部署上测得（Tailcat `52fbad3`，只用测试流量，Host 协议只发 `hello` 与 `agents.list`，测完全部删除）：一台 Mac 与一台群晖（DSM）在同一个路由器后面，路由器用透明代理把 UDP 送进 Hysteria；两台公网服务器 HK、US，HK 上自建 DERP。

| 路径 | 显示的路径 | 往返延迟 | 吞吐 | 负载下延迟 |
|---|---|---|---|---|
| Mac → DSM（同一局域网） | 局域网直连 | 7 ms | 17.6 Mbit/s | 21 ms |
| US → HK（都在公网） | 直连 | 147 ms | 6.3 Mbit/s | 148 ms |
| US → DSM（路由器后） | “直连”，地址是 HK | 186 ms | 0.2 Mbit/s | 16.8 s |
| US → DSM，强制走 HK 的 DERP | DERP | 192 ms | 3.5 Mbit/s | 239 ms |
| US → Mac（路由器后） | “直连”，地址是 HK | 193 ms | 0.2 Mbit/s | 19.2 s |
| US → Mac，强制走 HK 的 DERP | DERP | 195 ms | 3.6 Mbit/s | 249 ms |

原始 TCP 对照（从 HK 下载）：US 38 Mbit/s，Mac 41 Mbit/s，DSM 110 Mbit/s。Mac 直接局域网连 DSM 的 Host 往返 6 ms。

- 透明代理后面的主机，UDP 被送进 Hysteria，Tailcat 以为打通了直连，实际吞吐只有 DERP 的约十五分之一，负载下延迟十几秒。这些主机要么让路由器放行 Tailcat 的 UDP，要么只走 DERP。
- 三台设备同时连同一个地址正常；连接空闲 75 秒后可以继续用。
- Tailcat 重启后客户端转发约 33 秒恢复（`TestSurvivesTheServerRestarting`）。路由器后面的 Mac 运行自动判断：到 DSM 局域网直连，丢包 2%，保持直连；到 HK 直连，丢包 0%；到 US 假直连，测到 15%，换成中继，约 200 ms。
- 没有测到：大陆的线路；Mac 开 TUN 模式的代理。
- DERP 用 IP 加自签证书（`CertName: sha256-raw:…`）可以工作，地址里会带上这些信息。`derper` 默认把密钥写到 `/var/lib/derper`。

### 透明代理后面 UDP 为什么慢

用测试包直接量 UDP（US 发、路由器后面的 DSM 与 Mac 收，HK 直连作基准）：

| 下行包大小 | 1 Mbit/s | 5 Mbit/s | 20 Mbit/s |
|---|---|---|---|
| HK 直连，任何大小 | 0% | 0% | 0% |
| 路由器后面，300 B | | 15.7% | |
| 路由器后面，1200 B | 15.4% | 14.1% | 15.4% |
| 路由器后面，1400 B | 27.8% | 30.1% | 26.8% |

- 丢包率与速率无关，不是带宽不够。1400 B 的 27% 约等于 1−0.85²：HK 的 Hysteria 最大包长 1200，大包被分成两片，丢一片就全丢。上行基本不丢。
- Tailcat 的包大约 1400 B。TCP 经过 27% 丢包、190 ms 往返的路径，按 Mathis 公式约 100 Kbit/s，与测到的 99.8 Kbit/s 相符。所以假直连慢不是 Tailcat 的问题；DERP 走 TCP，由 Hysteria 的流负责重传，不受影响。
- 已排除：HK 的 SOCKS5 出站（0%）；HK 的 UDP 缓冲区（测试期间内核丢包计数没变）；端口跳跃造成断流（带保活 200 秒，每 10 秒到达率稳定在 84–86%）。
- 对照：同一个 Hysteria 从 US 连 HK，1 Mbit/s 与 300 B 都是 0%，所以固定 15% 不是 Hysteria 本身造成的。它在较高速率下另有丢包（1200 B、5 Mbit/s 30.8%，20 Mbit/s 20.2%），原因没有查。
- 固定 15% 来自运营商网络，这边解决不了。这种网络里 Tailcat 要走 DERP，所以有按设备的“只走中继”选项，默认关闭。

## App 的连接

- Mac 唤醒、网络变化、回到 App 时立即检查每台主机的连接（2 秒内没有回应就重连），等待重试的立即重试（参考 T3 Code 的做法）。
- 用后面的路线连着时，每分钟（以及上述时刻）用只说 `hello` 的临时连接试前面的路线，答应且 `hostId` 相同就换过去（实测本机端口转发：约 63 秒换到前面的路线，切换 26 毫秒；关掉它 0.5 秒后回到后面的路线）。
- 用着的连接断开时先显示“连接中”安静重连，再失败才显示原因；`hello` 的协议版本不在 App 支持的范围内时，说明是这台主机的 Host 需要更新，还是 OrZen 需要更新。
- 设置的“设备与连接”页列出路线：正在使用的一条、设为首选、移除（悬停时显示）；添加路线是用那条地址再添加一次这台主机。
