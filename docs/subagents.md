# 子代理的委派与管理

管 `delegate` 扩展：Agent 怎样把任务交给别的 Agent，用户怎样在 App 里查看、发起、停止和合并。改 `Host/src/extensions/delegate/` 或子代理的界面前先读；工具、默认值或显示规则变了就更新这份。

团队不是子代理：它是一个项目里各有角色的普通对话，见 [host-extensions.md 的 relay](host-extensions.md#relay)。

## Agent 用的工具

任务可以交给这台主机上任意的 Agent 与模型，例如 Codex 交给 Claude、Claude 交给 Pi 上的模型。

| 工具 | 作用 |
|---|---|
| `delegate_agents` | 可用的 Agent 与模型 |
| `delegate_task({prompt, agent?, model?, effort?, title?, worktree?, wait?, timeoutSeconds?})` | 建子对话并发出任务。默认等到做完，把最后的回答作为工具结果；等待超过时限（默认 20 分钟）返回“仍在运行”；`wait: false` 立即返回 |
| `delegate_result`、`delegate_list` | 取结果、列出任务 |
| `delegate_send` | 追问并等回答。运行中的消息在两步之间送达，所以送不进卡在一步里的任务 |
| `delegate_inspect({conversationId, limit?})` | 不等待：正在运行的步骤与时长、多久没有新记录、后台命令、待回答的请求、最近的记录 |
| `delegate_stop({conversationId})` | 结束自己派出的任务，连同它的后台命令和下面的任务；上下文留着，`delegate_send` 能接着做 |
| `delegate_cleanup` | 删除子对话的工作树，分支保留 |

- **工作树**：`worktree: true` 时，子对话在 `.orzen/worktrees/<编号>` 的新工作树与分支 `orzen/<编号>` 上工作，并行的子代理不会改同一份文件。目录写进 `.git/info/exclude`。
- **权限**：同一个 Agent 的子对话继承父对话的权限模式，不比父对话放得更宽；别家的权限模式无法对应，用它自己的默认值。
- **层数**：子代理再委派最多 3 层（设置 `maxDepth`）。

## 怎样算做完

- 这一轮结束、且没有命令留在后台才算完成。留在后台时等待继续，它因命令结束而自己开始的几轮不上报，最后没有后台工作的那一轮才是结果。这期间显示为运行中，不能合并和清理工作树。只剩自己约的唤醒（`wakeup`）时算做完。
- 没有工具调用在等结果时（`wait: false`、超时、调用被断开），结果以子对话的身份作为消息发给父对话，父对话开始新的一轮。被停止的一轮不发。
- 后台工作没有下一轮就结束了（会话关闭、Host 重启），父对话会收到说明和上一个回答。重启后会自动接着做的，等那一轮；不会接着做的，告诉父对话没有完成。
- 等待被 Host 重启打断后，父对话下一轮被告知任务仍在继续，不要重派。
- 等待期间用户直接在子代理里另问的问题，不算任务的结果。
- **停止子代理时，它的后台命令一起结束**（关闭它的会话，下一条消息用原生会话继续）。顶层对话的停止不影响后台命令，它们可能属于更早的一轮。
- 30 分钟（`quietMinutes`）没有新记录时，父对话的 Agent 收到一次提醒。在等回答、在等它自己的子任务、或用户从 App 派出的不提醒。

子对话是普通对话，会话打开时加上“你是子代理、最后给出完整结果”的说明；结果最多 3 万字。父对话里有一条 `x.delegate.task`，随子对话每一轮更新状态与结果。

## App 用的方法

| 方法 | 作用 |
|---|---|
| `delegate.tree {conversationId}` | 下面所有层级的子对话：标题、Agent、模型、状态、谁发起的、任务摘要、结果开头、工作树、待回答请求数 |
| `delegate.start {parentId, prompt, title?, agent?, model?, effort?, worktree?, report?}` | 用户发起委派，没给 `agent` 用父对话的。结果写进父对话的 `x.delegate.task`；`report: "turn"` 时还发给父对话的 Agent 接着处理 |
| `delegate.stop {parentId}` | 停止这个对话下所有正在运行的子对话 |
| `delegate.merge {childId}` | 把子对话的分支合并到主仓库检出的分支。先用 `git merge-tree` 检查，能干净合并才 `git merge --no-ff`；有冲突只返回文件列表，什么都不改 |
| `delegate.cleanup {childId}` | 删除工作树，分支保留 |

用户发起的委派，消息的发送者是用户本人（扩展用 `MethodContext.user` 和 `host.send({asUser})`）。单个子对话的插话、停止、回答请求用普通的 `message.send`、`turn.interrupt`、`request.respond`。

## 界面

- 会话列表只列最上层的对话，有子对话的显示简短汇总。
- 子代理是一叠卡片（Mac 在右侧）：第一张是“旁问与子代理”的清单，后面每个一张，和清单同样的顺序。旁问在前、子代理在后；每组里在干活的在前（按开始从新到旧，运行中位置不跳），其余按最近活跃（用户要求）。
- 每个子代理有 Agent 给的标题和一张对话里不重复的像素头像，运行中头像会动。卡片上能查看、插话、停止，有工作树的可以合并、删除工作树。
- **打开时最前面是哪一张**（用户要求，两端共用 `AsideMemory.front`）：上次打开的旁问，没有记录时是最近用过的旁问，没有旁问就是清单。没问过也没写字的空旁问不算；写了字没发出的算，字留到关掉那张卡片或退出 App。点了具体的东西（某个子代理、某个文件）而打开时直接到那一张。
- 子对话的请求出现在最上层对话里，在那里回答；Codex 自带的子代理的审批和提问也一样。
- 上层对话的状态：任一子对话在等待回答时显示“等待回答”，任一在运行时显示运行标记。

## 验证

- `Host/scripts/orchestration-e2e.ts`：真实 Agent 之间互相委派，子代理的权限请求在父对话里确认。
- `Host/scripts/background-e2e.ts`：子代理把命令留在后台、查看、结束、继续，关闭后没有残留进程。
