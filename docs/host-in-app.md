# Mac App 自带的 Host

Mac App 里带着一份打包好的 Host 和 Node，第一次打开时在后台装好、启动，以后每次登录自动运行。用户不需要开发者证书、源码目录，也不需要自己装 Node。

## App 里有什么

| 位置（App 的 Contents 下） | 是什么 |
|---|---|
| `Resources/Host/node` | Node.js（版本与校验值写在 `Host/macos/node-version`），带 JIT 权限签名（`Host/macos/node.entitlements`） |
| `Resources/Host/host/` | 暂存好的 Host 运行时：源码、生产依赖、各平台的隧道程序、身份设置 |
| `Library/Helpers/OrZen Host.app` | launchd 运行的小程序（`Host/macos/main.c`），系统权限记在它名下 |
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
