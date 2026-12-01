# 子代理与团队的管理

delegate 扩展让 Agent 能委派任务（见 [host.md](host.md#delegate)）。用户在 App 里同样能看清楚每个对话下面挂着什么，自己发起委派、分配任务、合并结果。这些是扩展里给 App 用的方法，不动内核。

## 委派

| 方法 | 作用 |
|---|---|
| `delegate.tree {conversationId}` | 这个对话下所有子对话（含更深的层级）：编号、标题、Agent、模型、状态（运行中、等待回答、空闲、失败）、谁发起的（Agent 或用户）、任务摘要、最后结果的开头、worktree（路径、分支、基于哪个分支）、待回答请求数 |
| `delegate.start {parentId, prompt, agent, model?, effort?, worktree?, report?}` | 用户在某个对话里发起委派。子对话结束时，结果作为 `x.delegate.task` 条目出现在上层对话里；`report: "turn"` 时还以子对话的身份把结果发给上层对话的 Agent，让它接着处理 |
| `delegate.stop {parentId}` | 停止这个对话下所有正在运行的子对话 |
| `delegate.merge {childId}` | 把子对话的分支合并到它的基础分支。只在能干净合并时执行；有冲突时返回冲突文件列表，不改动任何文件，由用户交给某个 Agent 处理 |
| `delegate.cleanup {childId}` | 删除子对话的 worktree，分支保留（Agent 已有同名工具） |

单个子对话的插话、停止、回答请求，继续用普通的 `message.send`、`turn.interrupt`、`request.respond`。

## 团队

团队是一个项目里的对话加上各自的角色，成员是普通对话，不是主对话下面的子对话。角色、任务板、发版记录与 App 的方法见 [host.md](host.md#relay)。

## 界面

- 会话列表只列最上层的对话。有子对话的对话显示简短的汇总，例如“子代理 3 · 1 个等待回答”。
- 打开对话后，子代理是一叠卡片（Mac 在右侧）：第一张是清单，后面每个子代理自动一张，按开始的先后，顺序固定。每个子代理用 Agent 给它的标题（委派时的标题、Claude Code 的简短说明、Codex 的任务名）和一张对话里不重复的像素头像，运行中头像会动。卡片上能查看、插话、停止；有 worktree 的子对话可以合并、删除工作树。
- 子对话的请求出现在最上层对话里，在那里回答。Codex 自带的子代理（它内置的协作功能）的审批请求和提问也一样。
- 上层对话的状态：任一子对话在等待回答时，上层对话显示“等待回答”；任一子对话在运行时，App 根据已同步的对话记录显示运行标记，不需要 Host 另外汇总。

## 实现说明

- 用户发起的委派、派任务，消息的发送者是用户本人：扩展方法的调用上下文带上调用的用户（`MethodContext.user`），扩展用 `host.send({asUser})` 代为发送。
- `delegate.merge` 先用 `git merge-tree --write-tree` 检查，能干净合并才执行 `git merge --no-ff`。
