# 写扩展

讲扩展是什么样的模块、从哪里加载、怎样不重启就更新、能用哪些接口和用户打交道。写新扩展，或改 `Host/src/core/extensions.ts`、`loader.ts`、`Host/src/contracts/extensions.ts` 前先读；加载规则、设置类型或通用显示变了就更新这份。每个内置扩展做什么见 [host-extensions.md](host-extensions.md)。

## 原则

做法参考 Pi Coding Agent 的扩展。

- **只有一种机制：扩展。** 没有单独的插件协议。需要别的语言、重依赖或另一台主机的功能，由扩展自己去连接外部进程或服务，内核不知道它们的存在（比如 `ucu` 启动 UCU 的子进程，`tunnel` 启动隧道程序）。
- **装扩展不改 Host 的代码。** 内置的和放进目录的用同一个加载器；内置的可以关掉，也可以用同名扩展替换。
- **App 不必认识每个扩展。** 扩展用通用的元素和用户打交道：提问、通知、带显示信息的条目、按说明生成的设置表单。
- **靠信任，不分权限。** 扩展在 Host 进程里运行，权限和 Host 一样。所以启用、停用、修改设置只接受主令牌和你的设备。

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

- 名字只能用小写字母、数字和连字符。客户端以 `<名字>.<方法>` 调用它的方法，它的条目种类是 `x.<名字>.*`。
- **`setup` 只做注册。** 子进程、连接、定时器在第一次用到时才启动，在 `stop` 里结束。要随 Host 启动的，在 `setup` 里安排一个任务：任务在 Host 开放连接之后才执行，试运行失败的版本不会启动它们。
- `stop` 可能被调用多次，也要能处理还没启动的情况；停用后再启用时 `setup` 会再调用一次。
- 放进数据目录的扩展不引用 Host 的代码，只用 `setup` 拿到的 `host`。
- 要让 App 区分错误，抛出带 `code` 的错误（见 `contracts/errors.ts`），Host 原样转给 App。
- 按对话保存的数据用 `host.state.set(key, value, conversationId)`，对话删除时一起删除。按轮次保存的，在 `conversationForked` 时为新对话复制一份。
- 扩展之间不互相引用，共用的代码放 `src/extensions/shared/`。工厂参数只留设置里没有的计时与命令，供测试传入。

## 从哪里加载

| 来源 | 位置 |
|---|---|
| 内置 | `Host/src/extensions/<名字>/index.ts` |
| 本地 | `<数据目录>/extensions/<名字>.ts`、`.js`，或 `<名字>/index.ts`、`index.js`；放进去即可，可以直接写 TypeScript |

- 仓库的 `Plugins/` 放不随 Host 内置的本地扩展（现有翻译 `translate`），用时复制到数据目录。
- 同名的本地扩展替换内置的；本地的删掉后，内置的回来。
- 一个扩展加载失败只记下错误，其他照常加载；原因在 `extensions.list` 里。

## 不重启 Host 的更新

- **本地扩展**：Host 监视目录，文件停止变化 0.3 秒后重新扫描，按内容比较（`node_modules` 与隐藏文件除外），只处理新增、消失和变了的，其余不受影响。
- **内置扩展**：随 Host 的更新换上，见 [host-updates.md](host-updates.md#只改了扩展的更新)。`shared/` 变了，内置扩展全部重新加载。
- 重新加载用新的模块地址导入（地址带代数，用 Node 的 `module.registerHooks` 传给同目录的文件），所以改了辅助文件也会生效。旧模块留在内存里直到 Host 重启。
- 卸载时撤下方法、工具、钩子、监听与任务处理函数，再调用 `stop`。正在执行的调用照常跑完，到期的任务等新版本注册后再执行。内存里的状态不保留，`state` 与对话里的数据都在。
- 有变化时 Host 推送 `{"type": "host", "host", "methods"}`，App 不必重新连接；正在用的 Agent 会话下一轮重开，拿到新的工具和说明。

## 开关与设置

| 方法 | 作用 |
|---|---|
| `extensions.list` | 每个扩展的说明、来源、是否启用与加载、失败原因、设置说明与当前值（`secret` 只显示是否已设置） |
| `extensions.enable` / `extensions.disable` `{name}` | 立即启用或停用，重启后保持。数据和任务留着，再启用后接着用 |
| `extensions.configure` `{name, values}` | 修改设置，值为 `null` 时恢复默认 |

- 没有 App 的主机用环境变量 `ORZEN_DISABLED_EXTENSIONS`（逗号分隔）在启动时停用。
- 设置的类型：`text`、`secret`、`number`、`boolean`、`choice`（带 `choices`）、`list`、`json`、`models`（每个 Harness 一个模型，存为 `{agent, model}`，`model` 为 null 时用 Agent 的默认；没有设置的由扩展自己选）。
- 每次用到时用 `host.settings()` 读取，修改设置就不需要重启扩展。

## 扩展能用的接口

完整的接口和每项的约定看 `Host/src/contracts/extensions.ts`。读写记录、发消息、注册方法与 MCP 工具、任务、钩子的规矩见 [host.md 的“扩展”](host.md#扩展)。和用户打交道的有：

- `host.push(target, event, data)`：把数据推给 App。`target` 是 `{connectionId}`（调用方法的那个连接）、`{conversationId}`（正在查看它的连接）或 `{all: true}`。
- `host.notify({title, body?, level?, conversationId?})`：通知所有连着的 App；带对话时，webhooks 还发给没有连着的设备。
- `host.ask(conversationId, request, {signal?})`：在对话里出现一个待回答的请求。`request` 可以是问题、确认，或自己的文字和按钮 `{title, body?, choices: [{id, label, style?, password?}], image?, note?, passwordRejected?}`，回答是 `{choice, password?}`。
  - 对话被删除或 Host 重启时得到 `null`；`signal` 中止时撤回。
  - `password` 只交给扩展，不记进对话。`image` 是 `{method, params}`，App 显示时才调用，返回 `{png: <base64>}`，不保存。
  - 对话给 `null` 时是“主机自己的请求”，见 [host.md](host.md#主机自己的请求)。
- `host.createConversation(new, title)`：建一个还没有消息的对话，用来放扩展的请求。

目录在 `host.paths` 里：`data` 是这个扩展自己的（`<数据目录>/extension-data/<名字>`），另有 `chatRoot`、`defaultDirectory`、`home`。

## 通用的显示

App 遇到不认识的扩展条目（`x.<名字>.*`），按数据里的 `display` 显示；认识的（比如子代理）可以自己绘制。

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
- `conversation` 是一个对话的编号：这一行不随步骤折叠，点击打开那个对话；在另一台主机上时加 `machine`（那台 Host 的编号）。

## 和外部进程、别的主机一起工作

- 扩展自己启动子进程、连接服务，Host 不转发它们之间的数据。
- 和你其他主机上的同一个扩展往来用 `host.machines`：`call`、`note` 调用对方以 `handle` 注册的方法，`on('online')` 在对方连上时补做没做完的事。
- 和 App 之间的数据经过 Host 的连接：App 调用方法上传，扩展用 `host.push` 下发，大数据按块传送。

## 验证

加载、替换、停用和设置：`scripts/test-host.sh extension`；新扩展要在临时的测试主机上装一次，实际调用。
