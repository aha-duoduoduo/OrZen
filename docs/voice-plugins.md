# 语音输入与识别服务

这份文档说明 OrZen 的客户端语音识别实现、三种识别方式、多自定义服务管理，以及通用端侧模型下载与运行接口；改语音识别通道、自定义服务运行时、模型下载器或设置界面时同步更新。

在 Mac 和手机客户端按住输入框说话，说的话边识别边进输入框，松开后写入定稿；设置里打开“说完直接发送”时，定稿随即发出。所有识别均由客户端本地或直连服务方完成，不经过 Host。

## 三种识别方式

设置“语音输入 › 语音识别”展开只有三个选项，每台设备独立设置：

1. **内置（默认）**：用户不做任何设置时，开箱直接使用苹果系统自带的新一代端侧语音识别（macOS 26 / iOS 26 `SpeechAnalyzer` / `DictationTranscriber`，若当前语言不支持则回落到 `SpeechTranscriber`）。完全本机运行、零网络延迟、自动标点、离线可用，模型由系统管理；首次打开对话后会在后台预先准备模型，若模型仍在下载，界面会显示状态提示并完整缓存说话内容，不丢字。
2. **OpenAI 格式**：兼容标准 OpenAI `/audio/transcriptions` 语音转写接口，可填接口地址（留空默认 `https://api.openai.com/v1`）、密钥（存进系统钥匙串）、模型（留空默认 `gpt-4o-mini-transcribe`）与可选语言。返回中缺少合法 `text` 字段时当作错误提示，不会把网页或错误报文插进输入框。
3. **自定义**：可导入多个自定义识别服务脚本（支持选择本地文件，或从剪贴板粘贴脚本内容或 HTTPS 网址），在列表中单选当前在用的服务。每个服务拥有独立的目录、字段值、钥匙串密钥、持久化存储和端侧模型文件；移除一个服务时只删除它自己的这些数据，不影响其他服务。脚本在系统自带的 `JavaScriptCore` 沙盒中运行，只完成“音频进、文字出”的数据转换（可在端侧跑模型，或直连对应在线服务）；导入后若脚本声明了 `models`，设置页提供下载、暂停、继续、重新下载与清除入口；若声明了 `fields`，展示对应设置项；若均未声明，导入即用。

## 从链接导入与手动更新

除了导入本地文件和直接粘贴脚本内容，也可以把托管在 HTTPS 地址上的单文件脚本（例如开源端侧模型脚本 `https://example.com/qwen3-asr-0.6b.js`）直接通过链接导入：

1. **从剪贴板导入链接**：复制指向脚本文件的 `https://` 网址后，在 Mac 设置页点“从剪贴板导入”，或在 iPhone / iPad 设置页点“导入 › 粘贴”。App 会下载该脚本（GitHub 的文件页链接 `github.com/<用户>/<仓库>/blob/<分支>/<文件>` 按同一路径从 `raw.githubusercontent.com` 下载原始文件；文件夹页不是插件，按导入失败处理），并走与本地文件完全一致的语法与清单校验；若脚本声明了 `models`，导入后照现有流程手动点击下载。
2. **协议与内容限制**：仅接受 `https://` 链接，拒绝 `http://`、`file://` 等其他协议及降级重定向（最多允许 5 次 HTTPS 重定向）；拒绝网页响应与超过 2 MB 的文件。下载使用无缓存、无 Cookie 的临时会话。
3. **来源链接保密**：来源链接可能包含私密查询参数，仅保存在系统钥匙串中，与服务密钥一同隔离并在移除服务时一并清除，不写入明文配置文件、日志或错误提示。
4. **仅手动更新**：从链接导入的服务在设置列表该行会显示“更新”按钮。OrZen 不会在后台自动更新，也不会定时检查；只有用户主动点击“更新”时才重新拉取并校验脚本：
   - 校验通过后原子替换脚本，该服务已填写的字段、钥匙串密钥和本地状态存储全部保留不丢；
   - 若新脚本声明的模型（`models`、`prepareVersion` 或含 `prepare` 时的脚本内容）发生变化，自动清理不再使用的旧模型文件，随后按新脚本声明走现有模型下载流程；若未变，已就绪的本地模型保持不变；
   - 若下载失败或新脚本校验不通过，原有脚本、密钥与本地模型原样不动、照常可用。

## 自定义识别服务格式

自定义服务是一份单文件脚本，通过 `defineVoiceService({ ... })` 或 `module.exports = { ... }` 导出定义对象。

### 云端流式识别示例

```js
defineVoiceService({
  name: "示例流式语音",
  // 可选：需要用户填写的设置项；留空或省略时导入即可直接使用
  fields: [
    { key: "apiKey", label: "密钥", type: "secret", required: true, placeholder: "输入密钥" },
    { key: "language", label: "语言", type: "text", default: "zh" }
  ],
  // 期望客户端送入的音频格式
  audio: {
    format: "pcm",       // "pcm" | "opus" | "wav"
    sampleRate: 16000,   // 16000（默认）或 24000
    frameMs: 20,         // 每帧毫秒数，默认 20
    chunkFrames: 5,      // 每次 onAudio 合并几帧（pcm/opus），默认 5（100 ms）
    leadSilenceMs: 0,    // 可选：起音前补静音毫秒数
    bitrate: 32000       // format 为 "opus" 时的目标码率
  },
  keepAlive: true,       // 默认 true：空闲 2 分钟内保留上下文、模型会话与长连接以复用

  // 可选：按住输入框时提前预热建连或加载模型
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

### 端侧模型声明与下载

脚本可在顶层声明 `models` 数组与可选的离线准备回调 `prepare(ctx)`：

```js
models: [
  {
    id: "asr-model",              // 可选，服务内唯一标识（默认取 path）
    name: "模型名称",              // 可选，下载进度中显示的简称
    url: "https://.../model.tar.bz2", // 仅允许 https（本机调试允许 127.0.0.1/localhost）
    path: "model",                // 相对服务模型目录的落盘文件或解压目录，禁止路径穿越
    size: 878702423,              // 可选，预期字节数，用于显示总大小与校验
    sha256: "...",                // 可选，十六进制 SHA-256 完整性校验
    md5: "...",                   // 可选，十六进制 MD5 完整性校验
    extract: "tar.bz2"            // 可选："none"（默认）| "zip" | "tar.gz" | "tar.bz2"
  }
]
```

下载器行为：
- 流式写入 `<服务目录>/models/.downloading/<id>.part`，支持 HTTP `Range` 与 `If-Range` 条件断点续传，同时记录并核对 `ETag` / `Last-Modified` / 总大小；若远端文件已更新则自动从头重下，不拼接新旧版本。
- 自动拦截错误网页（`text/html` / HTML 或 XML 报错报文）与不匹配的压缩包头；校验 `size` / `sha256` / `md5` 不符时立即删除 `.part` 并报错，不留下损坏文件。
- 归档解压内置路径安全校验（拒绝 `..`、绝对路径与符号链接），先解入临时目录再原子切换，支持随时取消。
- 模型目录自动排除在 iCloud 备份之外；移除服务、清除或重下已就绪模型均需确认。
- 所有资源校验并解压完成后，在**无网络桥接**沙盒中执行一次可取消的 `prepare(ctx)`（适合清理多余示例文件、转换权重布局等）；全部成功后写入就绪标记。可在顶层声明可选的 `prepareVersion`（字符串或数字）标明准备结果的版本；未声明时，含 `prepare` 的脚本每次内容变更都会触发重新准备。

### 开源端侧模型完整示例（Qwen3-ASR 0.6B INT8）

下面是一份可直接导入使用的开源端侧语音识别脚本（模型来自社区开源导出包 `sherpa-onnx`），导入后在设置里点击下载模型即可完全离线识别：

```js
defineVoiceService({
  name: "Qwen3-ASR 0.6B（离线）",
  models: [
    {
      id: "qwen3-asr-0.6b-int8",
      name: "Qwen3-ASR 0.6B INT8",
      url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25.tar.bz2",
      path: "qwen3",
      size: 878702423,
      sha256: "393f8a14e2f5fb96746aaab342997a40641001fbd5bf9592a080a8329178ee96",
      extract: "tar.bz2"
    }
  ],
  fields: [
    {
      key: "language",
      label: "识别语言",
      type: "choice",
      default: "zh",
      choices: [
        { value: "auto", label: "自动检测" },
        { value: "zh", label: "中文" },
        { value: "en", label: "英文" },
        { value: "ja", label: "日文" }
      ]
    }
  ],
  audio: { format: "pcm", sampleRate: 16000, frameMs: 20, chunkFrames: 5 },
  keepAlive: true,

  async prepare(ctx) {
    const root = findModelRoot(ctx);
    const wavs = root + "/test_wavs";
    if (ctx.modelFiles.exists(wavs)) ctx.modelFiles.remove(wavs);
    const needed = ["conv_frontend.onnx", "encoder.int8.onnx", "decoder.int8.onnx", "tokenizer/vocab.json"];
    for (let i = 0; i < needed.length; i++) {
      if (!ctx.modelFiles.exists(root + "/" + needed[i])) {
        throw new Error("模型文件不完整，缺少 " + needed[i]);
      }
    }
  },

  async prewarm(ctx) {
    ensureQwenLoaded(ctx);
  },

  async start(ctx) {
    const model = ensureQwenLoaded(ctx);
    const chunks = [];
    let totalBytes = 0;

    return {
      onAudio(pcm) {
        chunks.push(pcm);
        totalBytes += pcm.byteLength;
      },
      finish() {
        if (totalBytes < 3200) return "";
        const merged = new Uint8Array(totalBytes);
        let offset = 0;
        for (let i = 0; i < chunks.length; i++) {
          merged.set(chunks[i], offset);
          offset += chunks[i].byteLength;
        }
        return runQwenASR(ctx, model, merged);
      },
      cancel() {}
    };
  }
});

let __qwenCache = null;

function findModelRoot(ctx) {
  if (ctx.modelFiles.exists("qwen3/conv_frontend.onnx")) return "qwen3";
  const entries = ctx.modelFiles.list("qwen3");
  for (let i = 0; i < entries.length; i++) {
    const cand = "qwen3/" + entries[i];
    if (ctx.modelFiles.exists(cand + "/conv_frontend.onnx")) return cand;
  }
  throw new Error("未找到 Qwen3-ASR 模型目录");
}

function buildUnicodeToByte() {
  const bs = [];
  for (let b = 33; b <= 126; b++) bs.push(b);
  for (let b = 161; b <= 172; b++) bs.push(b);
  for (let b = 174; b <= 255; b++) bs.push(b);
  const cs = bs.slice();
  let n = 0;
  for (let b = 0; b < 256; b++) {
    if (bs.indexOf(b) < 0) {
      bs.push(b);
      cs.push(256 + n);
      n++;
    }
  }
  const map = new Map();
  for (let i = 0; i < bs.length; i++) map.set(cs[i], bs[i]);
  return map;
}

function ensureQwenLoaded(ctx) {
  if (__qwenCache) return __qwenCache;
  const root = findModelRoot(ctx);
  const vocabObj = JSON.parse(ctx.modelFiles.readText(root + "/tokenizer/vocab.json"));
  const idToToken = [];
  const keys = Object.keys(vocabObj);
  for (let i = 0; i < keys.length; i++) {
    idToToken[vocabObj[keys[i]]] = keys[i];
  }
  const conv = ctx.onnx.load(root + "/conv_frontend.onnx", { threads: 4 });
  const enc = ctx.onnx.load(root + "/encoder.int8.onnx", { threads: 4 });
  const dec = ctx.onnx.load(root + "/decoder.int8.onnx", { threads: 4 });

  const kvIn = [];
  const kvOut = [];
  for (let i = 4; i < dec.inputs.length; i++) kvIn.push(dec.inputs[i].name);
  for (let i = 1; i < dec.outputs.length; i++) kvOut.push(dec.outputs[i].name);
  const kvMeta = dec.inputs[4];
  const kvDims = kvMeta.dims;
  const maxLen = kvDims[1] > 0 ? kvDims[1] : 512;

  __qwenCache = {
    conv: conv,
    enc: enc,
    dec: dec,
    convIn: conv.inputs[0].name,
    convOut: conv.outputs[0].name,
    encIn0: enc.inputs[0].name,
    encIn1: enc.inputs[1].name,
    encOut: enc.outputs[0].name,
    decIdsIn: dec.inputs[0].name,
    decAudioIn: dec.inputs[1].name,
    decMaskIn: dec.inputs[2].name,
    decPosIn: dec.inputs[3].name,
    decLogitsOut: dec.outputs[0].name,
    kvIn: kvIn,
    kvOut: kvOut,
    kvLayers: Math.floor(kvIn.length / 2),
    kvMaxLen: maxLen,
    kvHeads: kvDims[2],
    kvHeadDim: kvDims[3],
    kvDtype: kvMeta.type === "float16" ? "float16" : "float32",
    idToToken: idToToken,
    u2b: buildUnicodeToByte()
  };
  return __qwenCache;
}

function featToAudioLen(featLen) {
  const c3 = (n) => { n = Math.floor((n + 1) / 2); n = Math.floor((n + 1) / 2); return Math.floor((n + 1) / 2); };
  const ac = (x) => {
    if (x <= 0) return 0;
    x = Math.floor((x - 1) / 2) + 1;
    x = Math.floor((x - 1) / 2) + 1;
    return Math.floor((x - 1) / 2) + 1;
  };
  return Math.floor(featLen / 100) * c3(100) + (featLen % 100 > 0 ? ac(featLen % 100) : 0);
}

function decodeQwenTokens(ctx, model, ids) {
  const bytes = [];
  for (let i = 0; i < ids.length; i++) {
    const tok = model.idToToken[ids[i]];
    if (!tok) continue;
    for (let j = 0; j < tok.length; j++) {
      const b = model.u2b.get(tok.charCodeAt(j));
      if (b !== undefined) bytes.push(b);
    }
  }
  return ctx.encoding.utf8Decode(new Uint8Array(bytes));
}

function runQwenASR(ctx, model, pcmBytes) {
  const mel = ctx.audio.whisperMel(pcmBytes, { sampleRate: 16000, numMelBins: 128, normalize: true });
  if (mel.numFrames < 2) return "";

  const convRes = model.conv.run({
    [model.convIn]: { type: "float32", dims: [1, mel.numFrames, 128], data: mel.data }
  });
  const convOut = convRes[model.convOut];
  let encOut = null;
  const kv = ctx.onnx.createKVCache({
    layers: model.kvLayers,
    maxLen: model.kvMaxLen,
    kvHeads: model.kvHeads,
    headDim: model.kvHeadDim,
    dtype: model.kvDtype
  });

  try {
    const convT = convOut.dims[1];
    const validT = Math.min(featToAudioLen(mel.numFrames), convT);
    const mask = new Uint8Array(convT);
    for (let i = 0; i < validT; i++) mask[i] = 1;
    const encRes = model.enc.run({
      [model.encIn0]: convOut,
      [model.encIn1]: { type: "bool", dims: [1, convT], data: mask }
    });
    convOut.dispose();
    encOut = encRes[model.encOut];

    const audioLen = Math.min(validT, encOut.dims[1]);
    const ids = [151644, 8948, 198, 151645, 198, 151644, 872, 198, 151669];
    for (let i = 0; i < audioLen; i++) ids.push(151676);

    const lang = ctx.config.language || "zh";
    const langTokens = { zh: 8453, en: 6364, ja: 10769 };
    const suffix = lang !== "auto" && langTokens[lang]
      ? [151670, 151645, 198, 151644, 77091, 198, 11528, langTokens[lang], 151704]
      : [151670, 151645, 198, 151644, 77091, 198];
    for (let i = 0; i < suffix.length; i++) ids.push(suffix[i]);

    const ctxLen = ids.length;
    const prePos = new Array(ctxLen);
    const preMask = new Array(ctxLen);
    for (let i = 0; i < ctxLen; i++) { prePos[i] = i; preMask[i] = 1; }

    const preOut = model.dec.run(
      {
        [model.decIdsIn]: { type: "int64", dims: [1, ctxLen], data: ids },
        [model.decAudioIn]: encOut,
        [model.decMaskIn]: { type: "int64", dims: [1, ctxLen], data: preMask },
        [model.decPosIn]: { type: "int64", dims: [ctxLen], data: prePos }
      },
      {
        outputs: [model.decLogitsOut],
        kv: { cache: kv, inputNames: model.kvIn, outputNames: model.kvOut, position: 0 }
      }
    );
    let nextId = preOut[model.decLogitsOut].argmax(ctxLen - 1);
    preOut[model.decLogitsOut].dispose();

    const gen = [];
    let seenAsrText = lang !== "auto" && Boolean(langTokens[lang]);
    let curLen = ctxLen;
    while (nextId !== 151645 && nextId !== 151643 && gen.length < 192 && curLen < model.kvMaxLen && !ctx.signal.aborted) {
      if (nextId === 151704) {
        seenAsrText = true;
      } else if (seenAsrText) {
        gen.push(nextId);
        if (gen.length % 4 === 0) ctx.emitPartial(decodeQwenTokens(ctx, model, gen));
      }
      const stepOut = model.dec.run(
        {
          [model.decIdsIn]: { type: "int64", dims: [1, 1], data: [nextId] },
          [model.decAudioIn]: encOut,
          [model.decMaskIn]: { type: "int64", dims: [1, 1], data: [1] },
          [model.decPosIn]: { type: "int64", dims: [1], data: [curLen] }
        },
        {
          outputs: [model.decLogitsOut],
          kv: { cache: kv, inputNames: model.kvIn, outputNames: model.kvOut, position: curLen }
        }
      );
      nextId = stepOut[model.decLogitsOut].argmax(0);
      stepOut[model.decLogitsOut].dispose();
      curLen++;
    }
    return decodeQwenTokens(ctx, model, gen).trim();
  } finally {
    if (encOut) encOut.dispose();
    kv.dispose();
  }
}
```

### 运行时提供的通用能力

所有能力均运行在专用后台串行队列的系统 `JavaScriptCore` 沙盒中，不触碰主线程、界面或系统敏感权限：

| 能力 | 接口 | 说明 |
|---|---|---|
| 音频采集与编码 | `audio.format`: `pcm` / `opus` / `wav` | 采集、重采样与 16 kHz 原始 Opus 编码由系统原生 `AVAudioEngine`、`AVAudioConverter` 与 `AudioToolbox`（`kAudioFormatOpus`）完成 |
| 原生声学特征 | `ctx.audio.createFbank(opts)`（流式 HTK 40 维 Fbank + 滑动减均值）、`ctx.audio.whisperMel(pcm, opts)`（Whisper / Qwen3 128 维对数梅尔频谱） | 基于 Accelerate / vDSP 原生实现，避免在脚本里逐点算 FFT |
| 通用模型运行器 | `ctx.onnx.load(relPath, { threads, provider, optLevel })`、`session.run(feeds, { outputs, kv })`、`ctx.onnx.tensor(type, dims, data)`、`ctx.onnx.createKVCache({ layers, maxLen, kvHeads, headDim, dtype })`、`tensor.argmax(rowIndex)` | 内置 ONNX Runtime（默认 ARM64 CPU 优化，可选 `provider: "coreml"`）；支持零拷贝原位 KV 缓存更新与 F32/F16 快速 `argmax`，上下文释放时自动回收全部底层句柄 |
| 模型目录沙盒 | `ctx.modelFiles`（`list`、`exists`、`stat`、`readBytes`、`readText`、`writeBytes`、`appendBytes`、`remove`、`copySlice`、`transposeInt8`、`extractZip`） | 严格限制在该服务自己的 `models/` 目录内，拦截 `..`、绝对路径与符号链接；提供原生文件切片拷贝与分块 `int8` 转置，方便在低内存设备上转换外部权重 |
| 原生 HTTP | `ctx.http.request({ url, method, headers, body, timeoutMs })` | 基于 `URLSession`，无浏览器跨域限制，支持任意自定义请求头与二进制收发，取消时自动中止在途请求（`prepare` 阶段禁用） |
| 原生 WebSocket | `ctx.ws.connect({ url, headers, protocols, timeoutMs })` | 基于 `URLSessionWebSocketTask`，支持自定义握手头与 `Sec-WebSocket-Protocol`，同时提供 `recv(timeoutMs)` 拉取与 `onMessage` 监听（`prepare` 阶段禁用） |
| 通用编码与工具 | `ctx.encoding`（`utf8Encode/Decode`、`base64Encode/Decode`、`hexEncode/Decode`）、`TextEncoder`/`TextDecoder`、`setTimeout`/`clearTimeout`、`ctx.sleep`、`ctx.nowMs` | 原生直接拷贝 `Uint8Array`，避免逐字节转换 |
| 标准摘要与压缩 | `ctx.crypto`（`hash` 支持 `sha256`/`sha1`/`md5`、`hmac` 支持 `sha256`/`sha1`、`randomBytes`、`randomUUID`）；`ctx.zlib`（`gzip`/`gunzip`/`deflate`/`inflate`/`zlibCompress`/`zlibDecompress`） | 基于系统 `CryptoKit` 与系统压缩库 |
| 隔离存储与配置 | `ctx.config`（该服务的字段值）；`ctx.storage.get/set/remove` | 每个服务独立目录持久存储，移除服务时自动清理 |
| 中止与回调 | `ctx.signal`（`aborted`、`onAbort`）、`ctx.emitPartial`、`ctx.emitFinal`、`ctx.emitError` | 松手后最多等 30 秒出定稿，期间每收到一次 `emitPartial` 改为从那时起再等 15 秒，超时报“识别超时”；滑开取消或按 Esc 立即中止 |

## 性能与资源回收

- **主线程零阻塞**：录音、重采样、Opus 编码、声学特征提取、ONNX 模型推理、脚本执行与网络收发全部在后台队列完成；主线程仅接收 30 Hz 节流的音量值与文字更新。
- **低内存与自动释放**：单实例 `JSContext` 进程内运行，空闲 2 分钟、收到内存警告或空闲状态下退入后台时立即关闭连接、释放全部原生 ONNX 会话/张量/KV 缓存并销毁上下文；若在松手收尾途中锁屏或退入后台，手机端会申请短暂后台执行时间完成当前上传或定稿后再立即释放。导入时检查脚本在无网络、无存储、无模型目录的一次性沙盒中完成。
- **依赖准备**：ONNX Runtime 静态库由 `scripts/fetch-onnxruntime.sh` 下载并按 SHA-256 校验后组装到 `OrZenKit/Vendor/onnxruntime.xcframework`（不提交进仓库，构建与测试脚本自动准备与复用）。

## 代码位置

- `OrZenKit/Sources/COrZenONNX/`：C++ 封装的 ONNX Runtime 运行器与流式 `libbz2` 解压接口。
- `OrZenKit/Sources/OrZenVoiceCore/`：识别核心库（系统端侧识别、OpenAI 格式、原生音频与 Opus 编解码、原生声学特征、模型目录沙盒与安全解压、断点续传下载器、HTTPS 脚本拉取与安全校验、自定义识别服务沙盒与 ONNX/网络桥接），永久单元测试在 `OrZenKit/Tests/OrZenVoiceCoreTests/`。
- `OrZenVoice/Shared/`：App 侧的按住听写状态（`VoiceDictation`）、路由与测试替身（`VoiceRecognition`）、录音（`VoiceRecorder`）、多服务隔离存储与钥匙串读写（`VoicePreferences`、`VoiceModelManager`、`VoiceSettingsModel`）、波纹图层（`VoiceWaveLayer`）。
- `OrZenVoice/Mac/`：Mac 输入框按住与设置页。
