# 语音输入与识别服务

管客户端的语音识别：三种识别方式、自定义识别服务的脚本格式与运行接口、端侧模型的下载和更新。改 `OrZenVoice/`、`OrZenKit` 的 `OrZenVoiceCore` 或语音设置前先读；接口、下载与更新规则、超时或默认值变了就同时更新这份。

按住输入框说话，边说边识别进输入框，松开后写入定稿；打开“说完直接发送”时，定稿随即发出。识别都在客户端本机完成，或由客户端直连服务方，不经过 Host。

## 三种识别方式

每台设备独立设置（“语音输入 › 语音识别”）：

1. **内置（默认）**：苹果系统自带的端侧识别（macOS 26 / iOS 26 的 `SpeechAnalyzer`、`DictationTranscriber`，当前语言不支持时用 `SpeechTranscriber`）。离线可用、自动标点，模型由系统管理。首次打开对话后在后台准备模型；还在下载时，说的话完整缓存，不丢字。
2. **OpenAI 格式**：兼容 `/audio/transcriptions` 的接口。地址留空用 `https://api.openai.com/v1`，模型留空用 `gpt-4o-mini-transcribe`，语言可选，密钥存进系统钥匙串。返回中没有合法的 `text` 字段就当作错误，不会把网页或报错插进输入框。
3. **自定义**：导入识别服务的脚本，可以导入多个，单选当前在用的。
   - 从本地文件导入，或从剪贴板粘贴脚本内容或 HTTPS 网址。
   - 每个服务有自己的目录、字段值、钥匙串密钥、存储和模型文件；移除时只删除它自己的。
   - 脚本声明了 `models`，设置里就有下载、暂停、继续、重新下载与清除；声明了 `fields`，就有对应的设置项；都没有，导入即用。

## 从链接导入与更新

- 只接受 `https://` 链接，重定向最多 5 次、也必须是 HTTPS；拒绝网页和超过 2 MB 的文件。下载用无缓存、无 Cookie 的临时会话。之后的校验和本地文件一样。
- GitHub 的文件页链接（`/blob/`）改从 `raw.githubusercontent.com` 下载；文件夹页按导入失败处理。
- 来源链接可能带私密参数，只存在系统钥匙串里，不写进配置文件、日志或错误提示，移除服务时一起清除。
- **更新只在点“更新”后进行**。字段、密钥和本地存储都保留。拉取、校验或新模型下载失败时，原有的脚本与模型照常可用。
- **有没有新版由 App 自己检查**（`VoiceUpdateCheck`，2026-12-26 改；以前完全不检查，一直用着旧脚本也不知道）：
  - 取回链接里的脚本，只和本机最近取回的那份比较内容，不运行、不替换、不保存。
  - App 回到前台时，每个服务约一天查一次，失败的一小时后可以再查；设置里列出这些服务时也查一次。只在识别方式是“自定义”时查，因为其他方式下设置里不列服务，标记点进去什么也看不到。
  - 有新版时，设置入口出现更新用的暖色小点，服务名旁写“有更新”；更新或移除后消失。检查失败不提示，原来的标记不变。
  - 本机只记哪些服务有新版、上次查到结果的时间，不记链接。从本地文件导入的不检查。

**更新时模型有没有变**，看模型签名（`models`、`prepareVersion`，或含 `prepare` 时的脚本内容）：

- 没变，或旧版本来没有模型：直接换上新脚本，已就绪的模型不动。新版不再要模型时，清掉旧模型。
- 变了：
  1. 新脚本和新模型先放在服务目录的 `update-<模型签名>/` 里。准备步骤用新版自己的字段值和一份存储的副本，写坏了也碰不到旧版。这期间旧版照常使用，设置里显示下载进度，没在下载时显示“新模型未下载”；“有更新”只指链接里还有没取回的新版。
  2. 都就绪、并且没有正在进行的听写时才换上：旧模型挪开、新模型挪进 `models/`、再换存储和脚本。这几步都只是改名，存储满了也能完成；最后写服务清单，删掉旧模型和暂存目录。
  3. 换到一半退出的，下次打开设置时接着做完；清单没写上的，下次读清单时补上，在此之前不删旧模型。
- 按签名分目录，是为了不把被取代的下载留下的同名文件当成新版已下好的。后一次更新取代前一次时，前一次的下载随即停止。

## 自定义识别服务格式

一份单文件脚本，用 `defineVoiceService({ ... })` 或 `module.exports = { ... }` 导出定义。

### 云端流式识别示例

```js
defineVoiceService({
  name: "示例流式语音",
  // 可选：需要用户填写的设置项；留空或省略时导入即可直接使用
  fields: [
    { key: "apiKey", label: "密钥", type: "secret", required: true, placeholder: "输入密钥" },
    { key: "language", label: "语言", type: "text", default: "zh" }
  ],
  // 需要的音频格式
  audio: {
    format: "pcm",       // "pcm" | "opus" | "wav"
    sampleRate: 16000,   // 16000（默认）或 24000
    frameMs: 20,         // 每帧毫秒数，默认 20
    chunkFrames: 5,      // 每次 onAudio 合并几帧（pcm/opus），默认 5（100 ms）
    leadSilenceMs: 0,    // 可选：起音前补静音毫秒数
    bitrate: 32000       // format 为 "opus" 时的目标码率
  },
  keepAlive: true,       // 默认 true：空闲 2 分钟内保留上下文、模型会话与长连接

  // 可选：按住输入框时提前预先建立连接或加载模型
  async prewarm(ctx) {},

  // 开始录音时调用，返回本次会话处理器
  async start(ctx) {
    const ws = await ctx.ws.connect({
      url: "wss://example.com/v1/asr/realtime",
      headers: { Authorization: "Bearer " + ctx.config.apiKey }
    });
    ws.onMessage((msg) => {
      if (msg.type === "text") {
        const payload = JSON.parse(msg.data);
        if (payload.text) ctx.emitPartial(payload.text);
      }
    });
    return {
      // pcm: Uint8Array；opus: Uint8Array[]（原始 Opus 帧数组）；wav: 不调用
      async onAudio(chunk) {
        await ws.send(chunk);
      },
      // 松手后调用；wav 模式下参数为整段 WAV 的 Uint8Array；返回最终文字字符串
      async finish(wav) {
        await ws.send(JSON.stringify({ type: "end" }));
        const reply = await ws.recv(5000);
        ws.close();
        return reply ? JSON.parse(reply.data).text || "" : "";
      },
      cancel() {
        ws.close();
      }
    };
  }
});
```

### 端侧模型示例

完整的端侧识别脚本在独立仓库 `voice-plugins` 维护；最小结构如下：

```js
defineVoiceService({
  name: "端侧识别示例",
  models: [
    {
      id: "asr-model",              // 可选，服务内唯一标识（默认取 path）
      name: "模型名称",              // 可选，下载进度中显示的简称
      url: "https://example.com/model.tar.bz2", // 仅允许 https（本机调试允许 127.0.0.1、localhost）
      path: "model",                // 在服务模型目录里的文件或解压目录
      size: 878702423,              // 可选，预期字节数，用于显示总大小与校验
      sha256: "...",                // 可选，十六进制；也可以用 md5
      extract: "tar.bz2"            // 可选："none"（默认）| "zip" | "tar.gz" | "tar.bz2"
    }
  ],
  audio: { format: "pcm", sampleRate: 16000 },
  prepareVersion: "1",              // 可选；不写时，含 prepare 的脚本每次改动都重新准备
  async prepare(ctx) { /* 可选：不能访问网络，转换权重、清理多余文件 */ },
  async start(ctx) {
    const session = ctx.onnx.load("model/encoder.onnx", { threads: 4 });
    const chunks = [];
    return {
      onAudio(chunk) { chunks.push(chunk); },
      async finish() {
        // 提取声学特征（ctx.audio.whisperMel / createFbank）并执行 session.run(...)
        return "识别结果";
      },
      cancel() { chunks.length = 0; }
    };
  }
});
```

- 收声音的方法必须叫 `onAudio`，其他名字收不到。
- `finish` 返回的文字就是定稿；也可以在返回前调用 `ctx.emitFinal`，以先到的为准。两样都没有，定稿就是空的。

### 模型下载

- 流式写入 `models/.downloading/<id>.part`，断点续传带 `Range` 与 `If-Range`，并核对 `ETag`、`Last-Modified` 和总大小；远端文件变了就从头重下，不拼接新旧版本。
- 拦截错误网页和类型不符的压缩包；`size`、`sha256`、`md5` 不符时删除并报错。
- 解压拒绝 `..`、绝对路径与符号链接，先解到临时目录再换进去，随时可以取消。
- 全部就绪后执行一次 `prepare(ctx)`，成功才写入就绪标记。
- 模型目录不进 iCloud 备份；移除服务、清除或重下已就绪的模型都要确认。

### 运行时的能力

脚本在系统的 `JavaScriptCore` 沙盒里、专用的后台队列上运行，碰不到主线程、界面和系统权限。声学特征、张量和编码都由原生代码做，不要在脚本里逐点计算。

| 能力 | 接口 | 说明 |
|---|---|---|
| 音频 | `audio.format`：`pcm`、`opus`、`wav` | 采集、重采样与 Opus 编码由系统完成 |
| 声学特征 | `ctx.audio.createFbank(opts)`、`ctx.audio.whisperMel(pcm, opts)` | 流式 HTK 40 维 Fbank（滑动减均值）；Whisper / Qwen3 的 128 维对数梅尔频谱 |
| 模型运行 | `ctx.onnx.load(relPath, { threads, provider, optLevel })`、`session.run(feeds, { outputs, kv })`、`ctx.onnx.tensor(type, dims, data)`、`ctx.onnx.createKVCache({ layers, maxLen, kvHeads, headDim, dtype })`、`tensor.argmax(rowIndex)` | ONNX Runtime，默认 CPU，可选 `provider: "coreml"`；KV 缓存原位更新，不复制；上下文释放时回收全部句柄 |
| 模型文件 | `ctx.modelFiles` 的 `list`、`exists`、`stat`、`readBytes`、`readText`、`writeBytes`、`appendBytes`、`remove`、`copySlice`、`transposeInt8`、`extractZip` | 只限该服务自己的 `models/`；切片复制与分块转置用于在内存小的设备上转换权重 |
| HTTP | `ctx.http.request({ url, method, headers, body, timeoutMs })` | 没有跨域限制，可用任意请求头和二进制；取消时中止。`prepare` 里不能用 |
| WebSocket | `ctx.ws.connect({ url, headers, protocols, timeoutMs })` | `recv(timeoutMs)` 或 `onMessage` 接收。`prepare` 里不能用 |
| 编码与工具 | `ctx.encoding`（`utf8`、`base64`、`hex` 的 `Encode`、`Decode`）、`TextEncoder`、`TextDecoder`、`setTimeout`、`clearTimeout`、`ctx.sleep`、`ctx.nowMs` | |
| 摘要与压缩 | `ctx.crypto`：`hash`（`sha256`、`sha1`、`md5`）、`hmac`（`sha256`、`sha1`）、`randomBytes`、`randomUUID`；`ctx.zlib`：`gzip`、`gunzip`、`deflate`、`inflate`、`zlibCompress`、`zlibDecompress` | |
| 配置与存储 | `ctx.config`、`ctx.storage.get/set/remove` | 字段值；每个服务独立的持久存储 |
| 中止与回调 | `ctx.signal`（`aborted`、`onAbort`）、`ctx.emitPartial`、`ctx.emitFinal`、`ctx.emitError` | 松手后最多等 30 秒，每收到一次 `emitPartial` 改为从那时起再等 15 秒，超时报“识别超时”；滑开或按 Esc 立即中止 |

## 性能与资源回收

- 录音、编码、特征、推理、脚本与网络都在后台队列；主线程只接收每秒最多 30 次的音量与文字更新。
- 松手后先停止采集、通知识别结束，再关麦克风，让其他 App 的声音恢复：关麦克风要等系统，定稿不等它。
- `onAudio` 一段一段地等：前一段处理完才给下一段。每段的处理（例如一次网络往返）比这段声音本身还长时，会越积越多，松手后先补完这些再调用 `finish`。
- 每次说完，系统日志里（子系统 `OrZen`，类别 `voice`）写一行松手后各步的用时：通知识别、关麦克风、收到定稿、发出；自定义服务另有一行，写松手时还剩几段声音、多久收完。只记时间，不记说的话。
- 空闲 2 分钟、收到内存警告，或空闲时退入后台，就关闭连接、释放模型并销毁上下文。松手后正在定稿时锁屏或退入后台，手机申请短暂的后台时间，做完再释放。
- 导入时检查脚本用一次性的沙盒，没有网络、存储和模型目录。
- ONNX Runtime 静态库由 `scripts/fetch-onnxruntime.sh` 下载并校验，放在 `OrZenKit/Vendor/onnxruntime.xcframework`，不提交进仓库，构建与测试脚本自动准备。

## 验证更新检查

测试构建允许本机的 HTTP 链接。用 `python3 -m http.server --bind 127.0.0.1` 提供一份脚本，打开 `scripts/dev-app.sh --fresh -OrZenVoicePaste http://127.0.0.1:<端口>/service.js`，“从剪贴板导入”读的就是这个链接，不动真正的剪贴板。改掉脚本后，加 `-orzen.voice.updates.checked '{}'` 重新打开，当作一天没查过。

## 代码位置

- `OrZenKit/Sources/COrZenONNX/`：ONNX Runtime 的 C++ 封装与 `libbz2` 流式解压。
- `OrZenKit/Sources/OrZenVoiceCore/`：识别核心库；测试在 `OrZenKit/Tests/OrZenVoiceCoreTests/`，用 `scripts/test-kit.sh` 跑。
- `OrZenVoice/Shared/`：App 侧的听写状态、录音、服务的存储与钥匙串、波纹。
- `OrZenVoice/Mac/`：Mac 输入框按住说话与设置页。
