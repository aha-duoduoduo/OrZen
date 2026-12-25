# 对话里的富媒体

Agent 在回答里显示图片、视频、音频、PDF 和其他文件，App 用自己的组件显示，并在内置查看器里打开，不调用系统 App。

## Agent 怎么发

所有 Harness 用同一种写法，一个文件单独成段：

```markdown
![登录流程演示](https://example.com/demo.mp4)
```

路径要写绝对路径，或 https 地址；路径有空格时写成 `![名字](</a b/c.png>)`。相邻的图片并排显示。说明不允许相对路径：Agent 的命令常常先进到工作目录里的子目录，写出的相对路径对不上工作目录。已经写成相对路径的旧回答照样能显示：Host 按对话找文件时（一轮结束留副本、App 读文件 `files.read`、播放前留副本 `files.keep`，都经共用的 `conversationFile`），相对路径先在工作目录里找，聊天再到 `outputs/` 里找，只在 `outputs/` 之内，不往外找。App 读图都经 Host，所以各处一致。

写给用户的话（一轮的 `alert`，别的对话发起的一轮里用“提醒用户”写的）里的图片、视频同样留副本：一轮结束时，Host 把它显示的文件复制一份，记在这一轮的 `alertMedia` 上，清理副本时也算作在用；App 显示写给用户的话时用这些副本，Agent 放在自己临时目录里的图（Host 不让 App 直接读那里）也能显示。这之前结束的轮次，Host 启动 30 秒后补一次：文件还在的留副本，不在的记为空，每一轮只看一次。

- **怎么告诉 Harness：** 内置扩展 `media` 在 `sessionOpen` 时加一段说明。Claude Code 与 Pi 走 append system prompt，Codex 走 `developerInstructions`，新建和恢复的会话都会带上；已经开着的 Claude Code 或 Pi 进程要等下次打开会话才读到。
- **Agent 还是只发路径时：** 一段（或一个列表）里只有媒体文件的路径、行内代码或链接，也按媒体显示，前面可以有一个短标签，如 `截图：/tmp/a.png`。句子中间提到的文件名仍然是文字。解析在 `OrZenKit/Sources/OrZenKit/MarkdownBlocks.swift`，Host 一侧的对应规则在 `Host/src/extensions/media/sources.ts`。
- **WebM：** AVFoundation 不能播放，说明里要求 Agent 转成 mp4 或 mov；转不了的显示为文件。

## Host：快照

一轮结束时，`media` 扩展把回答显示的文件复制成附件，写进条目的 `data.media`（`source`、`id`、`name`、`mimeType`、`size`）。工具返回的 base64 图片和音频（MCP、Claude Code、Codex、Pi）不进记录，同样存成附件，`source` 为 `null`。

- 文件之后被改动或删除，对话里的内容不变；`/tmp` 里的文件也能显示。
- 同一对话里相同内容只存一份（按 sha256）。单个文件上限 200 MB，超过的不复制。
- 附件没有消息或条目引用时才会被清理；删除对话后随之清理。
- `GET /v2/attachments/<id>` 支持 Range 和 HEAD，令牌可放在 `?token=`，播放器直接按地址播放，本地、局域网和隧道走同一个地址。
- `files.keep({conversationId, path})`：为一个还没有快照的路径现做一份，只能访问 `files.read` 能访问的目录。
- Host 不转码。经中继时约 3.5 Mbit/s，1080p 的视频可能要缓冲。

## App

| 文件 | 职责 |
|---|---|
| `OrZenShared/Media/MediaItem.swift` | 媒体项、查看器的内容列表、从 Host 取内容 |
| `OrZenShared/Transcript/ImageStore.swift` | 文件放在缓存目录，内存里只留行内用的缩小副本（超过 256 MB 先清最久没显示的，内存紧张时清到四分之一）；透明图片按可见部分的亮度给出垫底颜色 |
| `OrZenShared/Media/SVGPicture.swift` | SVG 由 WebKit 画成 PNG 放在缓存文件旁边，行内、查看器、拷贝、存储都读它 |
| `OrZenShared/Media/MediaMetrics.swift` | 行内布局：并排图片等高成行 |
| `OrZenShared/Media/MediaPoster.swift` | 视频封面和时长、PDF 首页和页数 |
| `OrZenShared/Media/MediaPlayback.swift` | 全 App 唯一的播放器、画中画、系统的正在播放控制 |
| `OrZenMac/Media/` | Mac 的行、查看器、图片页、PDF 页、视频舞台 |

只有路径的图片（回合还没结束、Host 还没做快照时）按“对话 + 写出它的条目 + 路径”缓存：Agent 再次截图写到同一路径，之后的回答会重新读取，不会显示上一次的图。

透明图片画在深色背景上，可见部分偏黑时垫一层浅色底；浅色外观下可见部分偏白时垫深色底。查看器的背景总是黑色。

附件和由它生成的封面不会变，跨启动保留在 `Caches/<App 的 Bundle ID>/OrZen Media`（超过 2 GB 清掉最久没用的）；路径和网址的内容每次启动清空。

### 查看器

正文、步骤、已发送附件打开时，可以前后切换整个对话的图片、视频和 PDF；输入框里待发送的附件打开时，只在待发送的文件之间切换，并能直接移除。

| 操作 | Mac |
|---|---|
| 打开和关闭 | 从缩略图放大，关闭时回到原位；Esc 或 ⌘W 只关查看器 |
| 缩放 | 捏合、⌘+ 和 ⌘-、⌘0、双击；放大后双指移动 |
| 切换 | ← →、双指横滑（跟着手指走，手指一碰就停住还在滑的那张；松手时过了六分之一宽或快速甩出就翻页，否则回弹）、鼠标横向滚轮、两侧按钮、底部缩略图条 |
| 其他 | 拷贝（按钮短暂变成对勾）、存储、分享、放到卡片、外部打开、拖出、选取图片文字 |

缩略图条打开时一次就是最终宽度：正文只加载了一部分，先问出点开那张两边连续有哪些图，再淡入；之后补进更多时，看得见的几张位置不动。小图只为屏幕里和左右各几张取，滚出去的不再取，取失败的再次露出时重试；小图缓存有上限，不握着原图。手机的查看器没有这一条。

视频在正文原位播放，放大后接着播放，滚出屏幕时暂停。控制条有进度、时间、倍速、画中画，窄视频只留进度和放大。← → 在播放时快进快退 5 秒，暂停时切换媒体。音频在正文里播放。HTML 在卡片里打开，不嵌进正文，WebKit 视图会拖慢滚动。

## 验证

- `Host/test/media.test.ts`：说明、快照、Range、去重与清理、工具返回的媒体、路径识别。
- `OrZenKit/Tests/OrZenKitTests/MediaBlocksTests.swift`：哪些内容算媒体。
- `scripts/media-samples.sh <目录>` 生成测试媒体，不含用户的任何内容。
- `scripts/mac-gallery-check.sh <目录>`：现造 240 张编号图片的对话，后台录下打开查看器的过程，沿缩略图条滚到头并截图，打印各步的内存。改了缩略图条或查看器的内容列表就跑。
- 双指横滑：`scripts/mac-scroll.swift` 加 `MAC_SCROLL_AXIS=x` 发带阶段的横向滚动，窗口要在前面才会重绘，后台录不到画面移动。
- Mac 后台操作注意：`open -g` 的窗口常被别的窗口盖着，注入的点击和滚动到不了图片行；要用 UCU 的 `foreground=true`。正文里有声音的视频会真的响，测试优先用无声视频。
