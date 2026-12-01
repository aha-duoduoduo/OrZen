# 扩展

## 原则

做法参考 Pi（`pi --mode rpc` 所在的 Pi Coding Agent）的扩展、包与 RPC 模式下的扩展界面。

- **只有一种机制：扩展。** Host 没有单独的插件协议。需要别的语言、重依赖或另一台主机的功能，由扩展自己去连接外部进程或服务，内核不知道它们的存在。比如 `ucu` 扩展启动并连接 UCU 的子进程，`tunnel` 扩展启动隧道程序。
- **装扩展不改 Host 的代码。** 内置扩展和放进目录的扩展用同一个加载器加载。内置扩展可以关掉，也可以用同名扩展替换。
- **App 不必认识每个扩展。** 扩展通过通用的元素和用户打交道：提问、通知、带显示信息的条目、按说明生成的设置表单。新扩展不需要改 App。
- **靠信任，不分权限。** 扩展在 Host 进程里运行，权限和 Host 一样。启用、修改设置只接受主令牌（Mac App），其他设备不能改动扩展。

## 扩展的样子

一个模块默认导出一个扩展，或者一个返回扩展的函数（不带参数调用）：

```ts
export default {
  name: 'hello',
  description: '打个招呼',
  settings: [{ key: 'greeting', label: '问候语', type: 'text', default: '你好' }],
  setup(host) {
    host.method('greet', () => host.settings().greeting);
  },
  async stop() {}
};
```

- 名字只能用小写字母、数字和连字符，客户端以 `<名字>.<方法>` 调用它的方法，它的条目种类是 `x.<名字>.*`。
- `setup` 只做注册；长期运行的东西（子进程、连接、定时器）在第一次用到时才启动，在 `stop` 里结束。要随 Host 启动的（ucu、tunnel 的子进程，pi-config 更新装进 Pi 的扩展），在 `setup` 里注册并安排一个任务，任务在 Host 处理完上次留下的事、向 App 开放之后才执行，试运行失败的版本不会启动它们。`stop` 可能被调用多次，也要能处理还没启动的情况；停用后再启用时 `setup` 会再调用一次。
- 放进数据目录的扩展不引用 Host 的代码，只用 `setup` 拿到的 `host`；类型见 `Host/src/contracts/extensions.ts`。要让 App 区分错误，抛出带 `code` 的错误（`not_found`、`invalid`、`busy`、`expired`、`unsupported`、`forbidden`、`conflict`，见 `contracts/errors.ts`），Host 原样转给 App。
- 按对话保存的数据（`host.state.set(key, value, conversationId)`），所有者写对话编号：对话删除时一起删除。按轮次保存的数据，在 `conversationForked` 时为新对话复制一份。

## 从哪里加载

| 来源 | 位置 | 说明 |
|---|---|---|
| 内置 | `Host/src/extensions/<名字>/index.ts` | 随 Host 提供 |
| 本地 | `<数据目录>/extensions/<名字>.ts`、`.js`，或 `<名字>/index.ts`、`index.js` | 放进去即可，可以直接写 TypeScript |

- 仓库的 `Plugins/` 放不随 Host 内置的本地扩展，用时复制到 `<数据目录>/extensions/<名字>/`。现有 `translate`（翻译）。
- 加载顺序：内置、本地。同名的本地扩展替换内置的，所以可以用自己的版本替换某个内置扩展；本地的删掉后，内置的回来。
- 一个扩展加载失败（导入出错、`setup` 抛出），只记下错误，其他扩展照常加载；`extensions.list` 里能看到失败原因。

## 不重启 Host 的增删与重新加载

- 本地扩展：Host 监视 `<数据目录>/extensions/`（没有时创建），文件停止变化 0.3 秒后重新扫描。新出现的扩展加载，消失的卸载，文件内容变了的（扩展目录里除 `node_modules` 与隐藏文件外的全部文件，按内容比较）先卸载旧的、再加载新的；没变的照常运行，不受影响。
- 内置扩展：随 Host 的更新换上，见 [host-updates.md](host-updates.md) 的“只改了扩展的更新”。
- 内置扩展共用的代码放在 `src/extensions/` 下没有入口文件的目录里（`shared/`：原子写入、名称检查、时区、子对话的权限与最后回答等），它不会被当作扩展加载。这样的目录变了，内置扩展都算作变了，一起重新加载；它引用的内核文件同样指向正在运行的那份。
- 重新加载用新的模块地址导入（地址带代数），同一扩展目录里的其他文件跟着用新地址，所以改了辅助文件也会生效。旧模块留在内存里，直到 Host 重启。地址的传递用 Node 的 `module.registerHooks`。
- 卸载就是停用时的那一套：撤下方法、工具、钩子、监听与任务处理函数，再调用 `stop`。正在执行的方法与工具调用照常跑完；到期的任务等新版本注册处理函数后再执行。扩展放在内存里的状态不保留，`state` 与对话里的数据都在。
- 加载的扩展有变化，或 Host 不重启就换上了新版本时，Host 推送 `{"type": "host", "host", "methods"}`，App 据此更新版本号和可用的方法，不必重新连接。

## 开关与设置

| 方法 | 只限主令牌 | 作用 |
|---|---|---|
| `extensions.list` | | 每个扩展：名字、说明、来源、是否启用、是否已加载、失败原因、设置说明与当前值（`secret` 类型只显示是否已设置） |
| `extensions.enable` / `extensions.disable` `{name}` | 是 | 立即启用或停用，记在 Host 的数据库里，重启后保持 |
| `extensions.configure` `{name, values}` | 是 | 修改设置，值为 `null` 时恢复默认 |

- 停用会撤下这个扩展注册的方法、工具、钩子、事件监听与任务处理函数，再调用它的 `stop`。它的数据（`state`、对话里的 `ext` 与条目）保留，再次启用后接着用；它的任务留在任务表里，启用后继续执行。
- 环境变量 `ORZEN_DISABLED_EXTENSIONS`（逗号分隔）在启动时停用这些扩展，用于没有 App 的主机。
- 设置的类型：`text`、`secret`（不回传给 App）、`number`、`boolean`、`choice`（带 `choices`）、`list`（文字列表）、`json`、`models`（每个 Harness 一个模型，按 Harness 的 ID 存为 `{agent, model}`，App 从这台主机的 Agent 与模型里选择，`model` 为 null 时用 Agent 的默认模型；没有设置的 Harness 由扩展自己选择）。扩展用 `host.settings()` 读取，得到默认值与已保存值合并后的结果；每次用到时读取，修改设置不需要重启扩展。
- 内置扩展的设置：handoff 的交接上限、delegate 的层数与等待时间、teams 的消息上限、import 放进“聊天”的文件夹、keep-awake 的提前时间。checkpoints 与 files 用 `host.paths` 里的目录。
- 内置扩展在 `Host/src/extensions/` 下由加载器找出，`main.ts` 不逐个列出；测试与脚本直接传入扩展，设置用 `extensions.configure` 改，目录来自 Host 的配置（`host.paths`）。工厂参数只留设置里没有的计时与命令：automation、tunnel、ucu、keep-awake 的检查间隔、files 的图标检查间隔、webhooks 的重试间隔。

## 扩展能用的接口

`setup(host)` 拿到的接口见 `contracts/extensions.ts`。记录的读取与写入、发送消息、MCP 工具、钩子、任务、扩展状态的用法见 [host.md](host.md) 的“扩展”。这里只列和用户打交道、和外部打交道的部分：

```
host.settings()   这个扩展的设置
host.paths        data：这个扩展自己的文件目录（<数据目录>/extension-data/<名字>）；
                  chatRoot、defaultDirectory、home
host.push(target, event, data)
                  把数据推给 App：target 为 {connectionId}（调用方法的那个连接，来自
                  MethodContext）、{conversationId}（正在查看这个对话的连接）或 {all: true}。
                  App 收到 {"type": "extension", "name", "event", "data"}
host.notify({title, body?, level?, conversationId?})
                  通知：推给所有连接，event 为 "notification"；带对话时还发 noticed 事件，
                  webhooks 把它发给没有连着的设备
host.ask(conversationId, request, {signal?})
                  向用户提问或请求确认：在对话里出现一个待回答的请求（和 Agent 的提问一样），
                  用户回答后得到答案；对话被删除或 Host 重启时得到 null。signal 中止时撤回。
                  request 可以是问题、确认，或用授权卡片显示的自己的文字和按钮：
                  {title, body?, choices: [{id, label, style?, password?}], image?, note?, passwordRejected?}，
                  回答是 {choice, password?}。password 只交给扩展，不记进对话。
                  image 是 {method, params}：App 显示时调用这个方法，它返回 {png: <base64>}，图片不保存
host.createConversation(new, title)
                  建一个还没有消息的对话，用来放扩展的请求
```

## 通用的显示

App 遇到不认识的扩展条目（`x.<名字>.*`），按条目数据里的 `display` 显示：

```json
{
  "display": {
    "title": "子代理：写测试",
    "text": "在 claude-code 上运行",
    "status": "running",
    "detail": "完整的结果或说明，展开后显示",
    "actions": [{"label": "停止", "method": "delegate.stop", "params": {"parentId": "…"}}]
  }
}
```

- `status` 取 `running`、`done`、`failed`、`info`。
- `actions` 是按钮，点按时 App 以给出的参数调用这个方法。
- `conversation` 是一个对话的编号：这一行不随步骤折叠，点击打开那个对话（`relay` 用它）；对话在另一台主机上时，`machine` 是那台 Host 的编号。
- App 认识的扩展（比如子代理）可以不用 `display`，自己绘制。
- 设置表单按 `extensions.list` 给出的设置说明生成。

## 和外部进程、服务一起工作

- 扩展自己启动子进程、连接本机或远端的服务；Host 不转发它们之间的数据。
- 和你其他主机上的同一个扩展往来用 `host.machines`：`call`/`note` 调用对方以 `handle` 注册的方法（自动加扩展名作前缀），`on('online')` 在对方连上时补做没做完的事（`relay` 用它补发回答，`moves` 用它在主机之间搬对话）。
- 和 App 之间的数据，经过 Host 的连接传输：App 调用扩展的方法上传，扩展用 `host.push` 下发。连续的大数据按块传送。
