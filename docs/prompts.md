# 提示词的分层

管设置里“提示词”一页：各家 Harness 的规则文件、用户追加的内容、按模型的模板，以及它们怎样送到 Agent、在各台主机同步。改 `Host/src/extensions/prompts/` 或 `OrZenMac/Views/SettingsPrompt*.swift` 前先读；送法、生效时机或同步规则变了就更新这份。

## 各层

一个对话收到的系统提示，按顺序是：

1. **各家内置的**：随版本变，OrZen 读不到全文，只显示标题。
2. **全局规则文件**，各家自己在会话开始时读：

   | Harness | 文件 |
   |---|---|
   | Claude Code | 它目录里的 `CLAUDE.md` |
   | Codex | `AGENTS.md`，有 `AGENTS.override.md` 时读它 |
   | Pi | 它目录里依次找 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md` |
   | Antigravity | `~/.gemini/config/AGENTS.md`；已有 `~/.gemini/AGENTS.md` 或 `GEMINI.md` 时写那个 |
   | OpenCode | `~/.config/opencode/AGENTS.md` |
   | DeepSeek | `~/.dsh/AGENTS.md` |

3. **OrZen 加的**：对话协作、共用记忆、显示图片和文件、子代理说明、聊天文件夹。只显示，不能改。
4. **用户给这个 Harness 追加的。**
5. **按模型的模板**，追加在后面；Pi 的还可以“替换”第 2 层。

prompts 扩展的钩子排在所有扩展之后（`sessionOpen(…, {last: true})`），所以第 4、5 层总在 OrZen 加的之后。

## 怎样送到每家

第 2 层由 Host 写进各家的文件。第 3 至 5 层：

| Harness | 做法 |
|---|---|
| Claude Code | 开会话时追加在系统提示末尾（SDK 的 `systemPrompt.append`） |
| Codex | 开对话或恢复时作为开发者指令 |
| Pi | 启动时 `--append-system-prompt`；模板另走下面的方式 |
| Antigravity | 开会话时 `_meta.antigravity.systemPrompt.append` |
| OpenCode | 写成文件，启动时经 `OPENCODE_CONFIG_CONTENT` 的 `instructions` 指给它 |
| DeepSeek | 写成配置补丁，启动时 `--patch`，设系统提示的 `personaSuffix` |

其他 ACP Agent 声明了 `systemPrompt` 能力时，用协议的标准字段追加。

**Pi 的模板**放在 Pi 自己的目录 `model-prompts/`（一个模板一个 Markdown 文件，`models.json` 写每个模型用哪个），由 Host 装进 Pi 的扩展 `orzen-model-prompts.ts` 读取，所以终端里直接用 pi 也生效。扩展的源码是 `Host/src/extensions/shared/pi-model-prompts.ts`，Host 启动时跟着更新。“替换”顶替 Pi 目录里的全局规则，项目里的 `AGENTS.md` 保留。

## 什么时候生效

- 新对话马上生效。
- 进行中的对话在会话重开时生效：空闲 30 分钟后 Host 关掉会话，下一条消息重开。中途换模型，模板也要等重开。
- Pi 的模板每一轮都读，下一条消息就生效，换模型也跟着换。但 Pi 把改动作为一条更新接在后面，模型可能仍照着自己之前的回答。
- “替换全局规则”只有 Pi 能做：其他几家的规则文件是它们自己读的。

## 设置里列哪几家

- 全局提示词在各台主机同步，所以列出任何一台装了的；选中的那台没装的显示为灰色。
- Harness 配置只管一台主机，按那台装了的列；装了不止一家时才有“输入框的 Harness”。

## 同步

保存的那一份（规则、追加的、模板）在每台 Host 里各存一份，经主机之间的连接同步：

- 改了就带上时间和主机发给在线的主机，上线时也互相发一次，**较晚的为准**，收到的一方写进自己这台的各家文件。还没人改过的（各台从自己的 Pi 目录读来的模板）相遇时合在一起。
- **规则文件只在用户在 OrZen 里改过之后才由 Host 管**，没改过的 Agent 保持各台原样；`releaseRules` 放开后不再改。
- **已有的规则文件，开会话时不会被改回**：用户在别处改过的，设置页显示和保存的不一致，下一次在 OrZen 里改才覆盖。文件还不存在时，开会话前写进去，所以后装上的那家第一次就有。
- Pi 的提供方改名时，模板里的模型跟着改名。

## 方法

| 方法 | 作用 |
|---|---|
| `prompts.get()` | `layers`（保存的规则、追加的、模板、版本）和 `files`（这台主机上各家的规则文件，是否和保存的一样） |
| `prompts.machines()` | 每台在线主机的 `files` |
| `prompts.rules({agent})`、`setRules({agent, content})`、`releaseRules({agent})` | 读规则（没有保存的就读这台主机的文件）、保存并写到每台、放开 |
| `prompts.compare({left, right})`、`copyRules({from, to, lines})` | 两家规则逐条对照；把条目复制到另一家的同名小节末尾 |
| `prompts.setHarness({agent, content})` | 用户追加的 |
| `prompts.saveTemplate({agent?, name, mode, content, models, previous?})`、`removeTemplate({agent?, name})` | 按模型的模板，`agent` 默认 `pi`。一个模型只属于一个模板，写进新的就从旧的移走；`previous` 是改名前的名字 |
| `prompts.compose({agent, model?, conversationId?})` | 这个模型按顺序收到的各段，和重复的条目 `repeats` |

`compose` 的重复判定：去掉列表符号、空格、标点后，两字片段的重合度不低于 0.85，或一条整个包含在另一条里（至少 10 个字）。矛盾要读懂意思，不判断。

## 验证

没有固定的脚本。给每家各写一条规则和一条追加的内容，用现造的对话问一次，看两条是否都照做；改了 Pi 的模板，再在对话中途换一次模型。
