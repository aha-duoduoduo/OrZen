# 额度

管各家账户额度的读取、重置、Agent 的查询工具和“额度用完怎么办”的规则。改 `Host/src/extensions/limits/`、`usage/` 的团队用量、适配器的额度读取或 App 的用量圈前先读；读法、频率或规则变了就更新这份。

用量圈、设置里的额度、Agent 的工具和额度规则都从 `limits` 扩展读，同一套数据。

## 各家读到什么

| Harness | 读法 | 有什么 |
|---|---|---|
| Claude Code | SDK 的 `/usage`（claude.ai 的用量接口），重置另外问 | 每周窗口（账户有时还有 5 小时）、模型自己的每周窗口（Fable）、额外用量、重置卡 |
| Codex | `codex app-server` 的 `account/rateLimits/read` | 5 小时与每周窗口、积分、重置卡 |
| Pi | `models.json` 里各提供方的网关（new-api、One API 的 `/api/usage/token`，500,000 单位折 1 美元） | 余额，没有上限时剩余为空 |
| Antigravity | `agy -p /usage --output-format json`；`agy login --status` 用来认账号，只存不可逆哈希，不存不传邮箱 | 各组模型的 5 小时与每周窗口 |
| OpenCode | Go 订阅的 `https://opencode.ai/inference/go/v1/usage`，密钥取自它登录时保存的 `opencode/auth.json`，没有时取 `OPENCODE_API_KEY` | 5 小时、每周、每月窗口；没有 Go 订阅时没有 |
| DeepSeek | 密钥在 `$DSH_HOME/.env`，地址在它的配置补丁里；官方地址读 `/user/balance`，网关读 `/api/usage/token` | 余额 |

`limits.get({agent?, refresh?})` 返回窗口（已用百分比、重置时间、长度，模型自己的窗口带 `model`）、套餐、余额，以及 `extraUsage`（Claude 的额外用量，开启时才有）、`credits`（Codex 的积分）、`resets`（重置卡）。

Claude 的额外用量先读 `rate_limits.spend`（最小单位，带 `exponent`），没有再读 `extra_usage`（美分）。Fable 的窗口在读额度时来自 `rate_limits.model_scoped`，在重置和 `rate_limit_event` 里叫 `seven_day_overage_included`。

OpenCode、Antigravity、DeepSeek 要读过一次才知道有没有窗口，读到后在 Agent 的能力里声明，Mac 据此给侧栏底部留出用量圈。

## 读取的频率（`reads.ts`）

- 同一家同时来的几次查询合成一次。
- 要求实时的读取（Agent 的工具、App 的刷新）同一家一分钟最多真正读一次；有窗口用到 90% 以上时 15 秒一次。用掉重置、查询重置之后立即重读，不受限制。读取失败时保留上次的值。
- **Claude Code 的用量接口限制一个账户问的次数**，这台主机上的 App、借用它的主机都会来问，所以适配器平时用 10 分钟内读到的，要求实时时也至少隔一分钟。被限流时 Claude Code 返回自己缓存的额度，看不出来。
- 每次真正读到都推给所有连着的 App（`limits.changed`）。

## 回复带回的数字

Claude Code 和 Codex 每次回复都带回额度，适配器并进上次读到的，有变化就推给 App。它是多出的来源，不代替主动查询，也不推迟下一次查询。

- Claude Code 在 `rate_limit_event` 的 `unifiedWindows` 里给，用量是 0 到 1 的小数（2.1.345 核对）；Codex 在 `account/rateLimits/updated` 里给百分数和积分。
- 没带的项（额外用量、重置卡等）保持原值。整份的 `checkedAt` 仍是上次主动查询的时间，回复更新过的窗口另有自己的。
- 同一个窗口里，回复比已知的低不到一个百分点是取整不同，不更新。
- **借用**：数字归出借的那台主机登录的账号，由它告诉借用的主机，那边标 `elsewhere`，只在当前用的就是这台时才收。
- 同一个账号在几台主机上各自登录时，App 按整份额度的 `checkedAt` 取最新的一台。

## 重置卡

`resets` 按先用的排在前面，每项有编号、可用次数、清空哪些窗口、到期时间，和 Host 起的名字（“全量重置”“Fable 重置”）。重置的种类会变，所以 App 照原样显示，不写死。

- **Codex**：在读额度的同一个响应里，每张清空 5 小时与每周两个窗口。列出的比可用数少时，其余合成一项 `next`，由 Codex 自己挑。
- **Claude**：SDK 不给，要直接请求 `GET api.anthropic.com/api/oauth/usage?cedar_ember=1`，读 `cedar_ember.grants` 里 `usable_now`、未暂停、未过期的。令牌是 Claude Code 自己的：Mac 上在钥匙串 `Claude Code-credentials`（设了 `CLAUDE_CONFIG_DIR` 时后面加目录 SHA-256 的前 8 位），其他系统在 `.credentials.json`。
  - **这个接口按账号限次，不能每次读额度都问**：曾经这样做，一直被限流（429），重置跟着消失。
  - 所以结果存在数据目录的 `claude-resets.json`，超过一天才重查；用掉一张后和设置里点“查询”（`limits.queryResets`）时马上查。429 时按 `Retry-After`（没有就 5 分钟）等待。
- **兑换**：`limits.reset({agent, reset})` 返回 `{outcome, limits}`，`outcome` 是 `reset`、`nothingToReset`、`noCredit`、`alreadyRedeemed`。同一个 Agent 同时只兑换一次；请求编号保留到对方给出结果，失败重试用同一个，**不会兑换两次**。
- Codex 用 App Server 的 `account/rateLimitResetCredit/consume`。Claude 的兑换不是公开接口（`POST /api/organizations/{组织}/reset_rate_limits`，做法与 T3 Code 相同），随时可能失效。

## App 的显示

- 用量圈和悬停面板只画两个窗口（`LimitWindow.glance`）：账户最短的窗口，和一周以内最长的窗口；每月的只在详情里。账户只有一个窗口时，内圈是模型自己的窗口，只写模型名。
- 积分、额外用量与重置在设置里。每张重置单独一行，写到期时间，点“使用”要确认。

## 给 Agent 的工具

- `usage_limits`：各家的实时额度、重置卡，以及这个对话的额度规则。
- `usage_limit_rule`：设、改、取消一个对话的额度规则，自己的或别的对话的。工具说明要求只在用户这次明确要求时设，不凭以前的印象，也不主动提。
- `team_usage`（`usage/team-usage.ts`）：这个项目里今天有过活动的对话的用量、上下文与压缩、缓存、编译和测试次数，开头是合计和各家剩余额度；指定一个对话时加上今天每一轮。只用本机已有的记录，不查账号也不问模型。它的数字有这些局限：
  - **花费**：各家自己报的，没有的按 `worth.ts` 的单价表折算（取自 Pi 的模型列表，出新模型时补），表里没有的只写 Token。
  - **占每周额度的百分比**（`weekly.ts`）：本机的花费除以已用的百分数，得出 1% 值多少。已用不到 5% 或花费不到 1 美元时沿用上个周期的；同一账号在别处也用时偏大，Codex 用积分时偏小，借用时不换算。
  - **正在运行的一轮**：Claude Code、Codex、Pi 边做边报，算在内；经 ACP 的几家到结束才报。
  - **编译和测试次数**按命令怎么开头数，是约数；输出经过管道的看不出没通过。

## 额度规则（`on-limit.ts`）

**默认**：一轮因为额度用完失败就停下。“额度恢复后自动继续”开着、失败又给了恢复时间时，由 `automation` 到时继续，App 在失败那一行写出时间。不给恢复时间的（Pi、DeepSeek）不会继续。

Antigravity 把额度用完说在回答的最后一行（“⚠ Individual quota reached… Resets in 33h22m5s.”，第三方模型是“⚠ 5-hour third-party usage limit reached…”），适配器据此记为失败并换算出恢复时间。

**规则**是用完后依次尝试的几步，存在对话自己的扩展数据里：

- 换成某家的某个模型：先读一次那家的额度，已经用完的跳过。
- 用一张重置卡：当前这家最早到期的一张。
- 用积分：只看已经读到的，不为它另外读。

一轮因额度失败时，按顺序找第一步能用的，做完把这一轮接着发下去；接着的又用完时，试过的不再试。都用不上就回到默认。

**换回去**：规则记下设的时候的模型。换走以后，有一轮正常结束、而那个模型又有额度了，下一轮就换回。“又有额度”只看换走之后读到的；什么都读不到时，等失败时给出的恢复时间过了才换回，没给时间就留在换上的模型。换走时记下原来的权限和快速模式，换回时一起恢复。

**期限**：不设就一直有效；`turn` 到正在进行的（或下一轮）做完为止；也可以给一个时间。到期或取消时换回原来的模型。

设定、修改、取消、到期和每次执行，都在被设的那个对话里留一行（`x.limits.rule`）。这些行不说会不会自动继续，以失败那一行为准。

## Codex 的积分

Codex 窗口用完后，账户有积分就会自动花积分接着做，官方没有关掉的设置（“自动充值”是另一项，关掉后已有的积分照样会花）。Host 不拦；用户要求不用积分时，由 Agent 自己用 `usage_limits` 看着额度停下。

## 验证

- `Host/scripts/limits-e2e.ts`：真实的 Claude Code 和 Codex 各说一句，检查额度随回复更新、没有多查一次、借用的主机同样收到。
- `scripts/test-host.sh limit`：额度规则和用量的测试。重置会花掉用户真实的重置卡，不拿真实账号试。
