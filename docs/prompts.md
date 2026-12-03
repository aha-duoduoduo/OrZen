# 提示词的分层

设置里分层管理各家（Claude Code、Codex、Pi、Antigravity、OpenCode、DeepSeek）的提示词，能按 Harness、按模型区分，各台主机同步。Host 在 `Host/src/extensions/prompts/`；Mac 的设置页“提示词”把各层和最终内容并排显示，并能对照两家的规则文件（`OrZenMac/Views/SettingsPrompts*.swift`）。

## 各层

一个对话收到的系统提示，按顺序是：

1. 各家内置的系统提示。随版本变，只读，OrZen 读不到全文。
2. 全局规则文件，各家自己在会话开始时读：Claude Code 是它目录里的 `CLAUDE.md`，Codex 是 `AGENTS.md`（有 `AGENTS.override.md` 时读它），Pi 是它目录里的 `AGENTS.md`（依次找 `AGENTS.override.md`、`AGENTS.md`、`CLAUDE.md`），Antigravity 是 `~/.gemini/config/AGENTS.md`（已有 `~/.gemini/AGENTS.md` 或 `GEMINI.md` 时写那个），OpenCode 是 `~/.config/opencode/AGENTS.md`，DeepSeek 是 `~/.dsh/AGENTS.md`。
3. OrZen 加的：对话协作（relay）、共用记忆（memory，项目对话）、显示图片和文件（media）、子代理说明（delegate，子代理对话）、聊天文件夹（chats，没有项目的聊天）。只显示，不能改。
4. 用户给这个 Harness 追加的。
5. 按模型追加的模板。Pi 的模板还可以“替换”第 2 层。

## 怎样送到每家

| 层 | Claude Code | Codex | Pi | Antigravity | OpenCode | DeepSeek |
|---|---|---|---|---|---|---|
| 全局规则文件 | Host 写进装了它的主机上的文件 | 同 | 同 | 同 | 同 | 同 |
| OrZen 加的、用户追加的 | 开会话时追加在系统提示末尾（SDK 的 `systemPrompt.append`） | 开对话或恢复时作为开发者指令 | 启动 Pi 时 `--append-system-prompt` | 开会话时 `_meta.antigravity.systemPrompt.append` | 写成文件，启动时经 `OPENCODE_CONFIG_CONTENT` 的 `instructions` 指给它 | 写成配置补丁，启动时 `--patch`，设系统提示的 `personaSuffix` |
| 按模型的模板 | 开会话时按当时的模型挑出，接在用户追加的之后 | 同 Claude Code | 写进 Pi 目录的 `model-prompts/`，OrZen 装进 Pi 的扩展每轮按当时的模型读 | 同 Claude Code | 同 Claude Code | 同 Claude Code |

2026-12-04 用真实的 Antigravity、OpenCode、DeepSeek 各开一个测试对话验证过：规则文件里的一条和用户追加的一条，回答都照做了。

用户追加的和 Claude Code、Codex 的模板由 prompts 扩展在开会话时给出，它的钩子排在所有扩展之后（`sessionOpen(…, {last: true})`），所以总在 OrZen 加的之后。

## 什么时候生效

- 新对话马上生效。
- 正在进行的对话：Host 把空闲 30 分钟的会话关掉，下一条消息重开会话时生效。规则文件也是会话开始时读的。
- Pi 的按模型模板每轮都读，下一条消息就生效，对话中途换模型也跟着换。Claude Code、Codex 中途换模型，模型模板要等会话重开。
- “替换全局规则”只有 Pi 能做：另两家的规则文件是它们自己读的。

## 设置里列哪几家

设置页只列装了的 Harness（`agents.list` 的 `installed`）。全局提示词在各台主机同步，所以列出任何一台装了的；选中的那台主机没装的那家显示为灰色。Harness 配置只管一台主机，按那台装了的列，装了不止一家时才有“输入框的 Harness”。这一家的规则文件还不存在时，Host 在开会话前把保存的规则写进去，所以后装上的那家第一次开会话前就有了；文件已经在的不动，用户在别处改过的不会被改回，设置页显示它和保存的不一致。

## 同步

保存的那一份（规则文件内容、用户追加的、模板）在每台主机的 Host 里各存一份，通过主机之间的直连同步（`host.machines`）：

- 一台改了，带上时间和主机，发给其他在线的主机；收到的一方保留较晚的那份，写进自己这台的各家文件。
- 主机上线时互相发一次，较晚的为准。还没人改过的（各台第一次启动时，从自己的 Pi 目录读来的模板）相遇时合在一起。
- 规则文件只在用户在 OrZen 里改过之后才由 Host 管；没改过的 Agent，各台的文件保持原样。之后在主机上手动改了文件，`files` 里显示和保存的不一样，下一次改动会覆盖它；`releaseRules` 放开后不再改。
- Pi 的提供方改名时，模板里的模型跟着改名（Host 的 `modelsRenamed` 事件）。

## 重复和矛盾

`compose` 把除内置提示外的各段按条目比较，说法几乎一样的（去掉列表符号、空格、标点后，两字片段的重合度不低于 0.85），或者一条整个包含在另一条里的（至少 10 个字，例如只写了一条规则的前半句），列为重复。矛盾要读懂意思，`compose` 不判断。
