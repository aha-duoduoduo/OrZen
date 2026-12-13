# Mac App 自带的 Host

Mac App 里带着一份打包好的 Host 和 Node，第一次打开时在后台装好、启动，以后每次登录自动运行。用户不需要开发者证书、源码目录，也不需要自己装 Node。

## App 里有什么

| 位置（App 的 Contents 下） | 是什么 |
|---|---|
| `Resources/Host/node` | Node.js（版本与校验值写在 `Host/macos/node-version`），带 JIT 权限签名（`Host/macos/node.entitlements`） |
| `Resources/Host/host/` | 暂存好的 Host 运行时：源码、生产依赖、各平台的隧道程序、身份设置 |
| `Library/Helpers/OrZen Host.app` | launchd 运行的小程序（`Host/macos/main.c`），它下面所有进程的系统权限算在外层的 App 名下，询问和系统设置里写的是“OrZen”（2026-12-13 用发布的 0.1.11 在 macOS 26.6.2 上核对） |
| `Library/LaunchAgents/<Host 标识>.plist` | 登录项，由 SMAppService 注册 |

构建：`scripts/build-mac.sh` 先运行 `scripts/build-host-bundle.sh`，下载并校验 Node、暂存 Host（`npm ci` 只装生产依赖），放在 `DerivedData.noindex/host-bundle/`，内容没变就不重做；Xcode 的最后一个构建步骤 `scripts/embed-host.sh` 把它放进 App，按 App 的签名身份签好 Node、隧道程序和小程序，再生成登录项的 plist。这一步每次构建都会运行，但只有 Host 包、签名身份或这几个脚本变了才改 App 里的文件，并更新 `Contents/Resources/Host/stamp`；这个文件声明为这一步的输出，它变了 Xcode 才重新给整个 App 签名。Mac 代码没变时 Xcode 不签外层，所以这一步不能每次都重写、重签 Node 和隧道程序，否则外层的签名就对不上了。直接用 xcodebuild 而没有先打包时，App 不带 Host，照常连接别的方式装好的 Host。

## 第一次打开

`OrZenMac/Model/HostInstall.swift` 的 `ensure()`：首次启动的动画开始时调用，App 启动后也调用一次（同时只进行一次）。

1. 本机 Host 已经能连上就直接返回。
2. `~/Library/LaunchAgents` 里有同名的登录项，说明 Host 是从源码目录用 `Host/scripts/install-launch-agent.sh` 装的，不动它，只等它应答。
3. 否则安装自带的（测试副本只在带 `-OrZenInstallHost YES` 时安装，见下）：
   - 登录钥匙串里没有主令牌就生成一个，信任 `/usr/bin/security`，Host 的启动脚本和 App 读它都不会弹框；
   - 运行时目录（`~/Library/Application Support/<Host 文件夹>/runtime`）还没有版本时，用自带的 Node 运行 `stage-runtime.ts` 把自带的运行时暂存成第一个版本（依赖直接复制，不联网），装好启动器；
   - 用 SMAppService 注册 App 里的登录项，launchd 马上启动它。系统要求用户在“登录项”里允许时，打开那一页，并在失败原因里说明。
4. 等 Host 应答，最多 60 秒；失败时抛出 `HostInstall.Failure`，说明是给用户看的一行原因。

   暂存或安装的子进程失败时，它完整的错误输出追加到 Host 日志目录（`~/Library/Logs/<ORZEN_HOST_FOLDER>/`）的 `install-<日期>.log`，界面上只显示说明原因的那一句：暂存脚本报的“暂存失败：…”，或者 Node 因未捕获的错误退出时错误本身那一行，而不是它最后打印的版本号。暂存脚本对预检等子进程也这样取，并把子进程的完整输出转到自己的错误输出里。

登录项的 plist 不能写用户目录和 App 所在的位置，所以参数和环境变量里写 `~/`、`@app/`，由小程序在启动 Node 之前展开；`ORZEN_LOG_DIR` 让小程序把 Host 的输出写进 `~/Library/Logs/<Host 文件夹>/`。环境变量与安装脚本的一致：监听所有地址、数据目录、默认工作目录，`ORZEN_UPDATE_SOURCE` 指向 App 里的运行时，所以设置里的“更新 Host”从 App 自带的版本暂存（`stage-runtime.ts` 认出暂存好的运行时，直接复制依赖）。

测试副本（标识以 `.dev` 结尾的“OrZen 测试”）默认不安装也不更新主机，要试安装、首次启动装主机或装好后跟着 App 更新，带 `-OrZenInstallHost YES` 打开。装上的和正式版是同一个主机（同一个登录项、端口和数据目录），会连上本机的 UCU；用完 `scripts/dev-app.sh --quit`，它发现登录项是测试副本装的就卸掉。默认不装，是因为为别的测试打开它时装上的主机会在测试结束后一直运行。

测试用的构建可以用启动参数 `-OrZenUninstallHost YES` 打开 App：注销登录项，删掉 Host 的文件夹、日志和令牌，然后退出。

要看安装失败时界面显示什么，用 `-OrZenInstallHost YES -OrZenFirstLaunch YES -OrZenStageScript <脚本>` 打开测试副本：App 先用自带的 Node 跑这个脚本，它失败就照真实失败报告，在写令牌和暂存之前停下，什么都不装。

## 更新

App 用 Sparkle 从 GitHub 的发布版本更新（`OrZenMac/App/Updates.swift`）：自己在后台检查（每天一次）、下载，退出时装上，Sparkle 自己的窗口一律不出现。下好之后侧栏的齿轮右上角出现一个小圆点（和主机按钮上“别的主机在等你”的圆点一样），点齿轮直接打开“设置 › 设备与连接”；那里最上面一行是 App 的版本，可以随时“检查更新”，下好了就是“立即更新”：装上并重新打开 App，不用等退出（Sparkle 的 `immediateInstallationBlock`）。菜单“检查更新…”也打开这一页并检查。测试构建可以用 `-OrZenUpdateFeed <地址>` 换成本机的更新源（2026-12-03 用它验证了手动检查、下载、立即更新与重新打开）。新版本第一次打开时，`HostInstall.follow` 比较正在运行的 Host 的版本和 App 带的那份的提交（`build.json`），不同就让 Host 从 App 里的那份更新（它的更新来源就是 App 里的运行时），走启动器的试运行、确认与回滚。从源码目录装的 Host 不跟着 App 更新。

### App 换掉以后

App 更新时磁盘上的整个 App 都换了，正在运行的 `OrZen Host.app` 还是旧的那个。macOS 每次核对权限，都拿运行中的程序和磁盘上的比：对不上就拒绝，不询问，系统设置里仍然显示允许；更新前已经读过“文稿”的进程暂时还能读，更新后才第一次读的马上被拒绝。整个 `OrZen Host.app` 重新启动后恢复，不用重新允许。主机自己的更新只换它下面的 Host 进程，所以 2026-12-12 一台 Mac 自动更新到 0.1.11 后，“文稿”里有的项目突然读不了。

现在主机自己处理（`Host/src/core/mac-app.ts`），不用用户做什么：

- **认出换过**：比较 `OrZen Host.app` 的进程运行的那个文件（`lsof`）和磁盘上同一位置的文件是不是同一个（文件编号）。不要求小程序或启动器配合，所以从任何旧版本更新上来都认得出。
- **和更新合成一次重新启动**：新版本的主机由启动器确认之后、开始服务和续接对话之前，发现小程序是旧的，就让启动器退出，launchd 随即启动磁盘上的小程序。被打断的一轮这时还没有续接，所以只中断一次，多用约一秒。启动器确认之前不这样做，新版本启动不了时照常退回；退回去的旧版本启动时同样检查，也会换到新的小程序下面运行。
- **App 换了、还没有打开**：主机每 10 秒看一次，连续两次都是换过的，就自己从新的 App 更新（和 App 打开时请求的是同一次更新，等正在运行的对话结束，最多 10 分钟）。只改了扩展的版本照常先不重启就换上、加载失败照常换回，之后再重新启动。App 带的主机就是正在运行的这一版，或者更新失败，就等对话结束后只重新启动。等待期间 App 又换了一版，或者重新登录过，主机可能先停在较旧的版本，能正常使用，下次打开 App 时更新。
- 从源码目录装的主机不在 App 里，不做这些。

0.1.14 之前的主机没有这一段：从它们更新上来时，要等新的 App 第一次打开、主机更新之后才恢复。

验证：`Host/test/mac-app.test.ts` 用真实的小程序、`ps` 和 `lsof` 核对认得出换过，`test/updates.test.ts` 的最后两项是确认之后才整个重新启动、没有打开 App 时自己更新或重新启动。权限本身只能在虚拟机里看：设计目录 `vm/app-replaced/real/check.sh <仓库目录>` 用已发布的 App 和这个目录的主机走六种情况（从旧版更新、没打开 App、新版本启动不了、新扩展加载出错、只换 App、不允许读“文稿”），约 12 分钟，说明在 `vm/README.md`。改了启动器、更新、`Host/macos/` 或登录项时运行它。
