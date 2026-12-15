// Stands in for `pi --mode rpc` in tests, following Pi's RPC documentation: it answers commands,
// and a prompt runs one assistant message, a bash tool call and the end of the run. With
// ORZEN_PI_ASK=1, or 请求授权 in the prompt, the tool call waits for the approval dialog, as the
// bridge makes Pi do (请求授权：改 <文件> or 读 <文件> asks to change or read that file); with 提问 in the prompt, the question extension asks and the run ends
// with its answer; `sleep N` in the prompt makes the run take N seconds; what follows 思考： is
// its thinking; with 表格回答, an answer with a table, a list after it and code; with 长回答 in the prompt, the answer is a long one that arrives unevenly, a few
// characters to a few lines at a time, as a model's and the network's do; with 连着 N 遍 N of those and of the ones with a table in one; with 工作过程 it says what
// it does in pieces between two tool calls, then answers; with 发给 <对话>：<内容> it sends that to the
// conversation through the Host's conversation_send, as an agent does; with 提醒你：<一句> it tells the
// user that (notify_user), as a coordinator does; with 改设置 <对话>：模型=<id> 强度=<level> it changes what that
// conversation runs on (team_set_agent), as a coordinator does; with 回话：<一句> it answers
// with that line alone; with 没有新内容 it says a schedule's turn found nothing (nothing_new); with 先等 N 秒 it does nothing for N seconds first; with 慢启动 N 秒 it takes N seconds to take the message, as an agent opening its session does (Antigravity, 2 to 5); with ORZEN_PI_FORK_SECONDS set, branching a session takes that long, then fails as it does at once without it, so the branch starts fresh; with 中途压缩 it compacts within the turn, as a long one does, and works on until it is stopped; with 几个工具 it makes several calls of different kinds in a row, which the apps fold into one line, then answers; with 一次说完 a long answer arrives whole; with 节奏 慢, 中 or 快 a long one arrives evenly, some 30, 90 or 220 characters a second, a little at a time, and with 节奏 阵 a burst a second; with 先做 N 步 it first runs N commands, saying a line every ten, so that the turn is a very long one. The phone's UI tests
// run on it too (`scripts/ios-ui-test.sh`), so they cost no tokens.
// The arguments it was started with are reported back in `get_state`, with the model it starts with. In print mode (`-p`) it
// answers with what follows the last 回答： in the prompt, or a fixed line.
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.3.0-fake\n');
  process.exit(0);
}
if (args.includes('-p')) {
  // 慢一点 in the prompt: the answer takes three seconds, as a model writing a title may.
  if (args.at(-1)?.includes('慢一点')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
  process.stdout.write(`${args.at(-1)?.split('回答：').slice(1).at(-1)?.split('\n')[0] ?? '替身的回答'}\n`);
  process.exit(0);
}

const sessionId = args[args.indexOf('--session-id') + 1] ?? 'none';
/// The model a session starts with, as Pi's settings name it; ORZEN_PI_MODEL stands for them.
const starting = (process.env.ORZEN_PI_MODEL ?? 'deepseek/deepseek-flash').split('/');
const write = (record: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(record)}\n`);
const dialogs = new Map<string, (answer: Record<string, unknown>) => void>();
const userEntries: string[] = [];
let aborted = false;
/// What the session holds, as `get_session_stats` reports it.
let contextTokens = 1200;

const longAnswer = [
  '先说结论：这个问题的关键不在渲染速度，而在文字**到达的节奏**。模型和网络都是一阵一阵地送字，有时一次几个字，有时一次好几行，直接画出来就会一跳一跳的。',
  '',
  '## 怎么放出来',
  '',
  'Claude 的桌面版是这样处理的：收到的文字先放进一个小缓冲区，再按固定的小步放出来，每一步大约二十来个字符；缓冲区里积得越多，放得越快，但始终只比实际收到的晚半秒左右。',
  '',
  '放出来的每个词再单独淡入：',
  '',
  '- 每个词在 0.2 秒内从透明变成不透明，匀速变化；',
  '- 后一个词比前一个晚一点点开始，按字数错开，所以看起来像一条柔和的边缘在往前推；',
  '- 回答结束以后，最后几个词淡入完就不再有任何动画。',
  '',
  'This also works for English text: words such as streaming, pacing and fade arrive one after another instead of popping in as a block.',
  '',
  '最后补充一点：打开一个已经结束的对话、翻看历史、切换对话时，文字都直接显示，不播放这个效果，所以不会拖慢这些操作。'
].join('\n');

/// An answer with a table, a list after it and a code block (表格回答): for choosing words around them.
const tableAnswer = [
  '晚高峰的数字出来了，先看表格。',
  '',
  '| 指标 | 今晚 | 前两晚 |',
  '| --- | --- | --- |',
  '| 卡了放弃 | 8.9% | 11.4% |',
  '| 卡顿时间占比 | 2.1% | 1.8% |',
  '| 跳过一段 | 1 次 | 16 次 |',
  '',
  '- 卡顿时间里约一半来自一台联通 Safari：41 分钟里卡了 297 秒，它在两个地区之间来回切换。',
  '- 23:00 以后卡顿时间占比只有 0.1%。',
  '',
  '```js',
  'const region = pick(device, history);',
  '```',
  '',
  '下一步限制同一台设备在一段时间内只切一次地区。'
].join('\n');

/// 一次说完: every answer of the run arrives whole, for seeding a conversation with many turns fast.
let instant = false;

/// The long answer, a piece at a time: sizes and pauses that change as a model's and the network's do.
async function streamLong(text = longAnswer, rhythm?: string): Promise<void> {
  if (instant) {
    write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } });
    return;
  }
  let seed = 7;
  const random = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
  const rate = rhythm ? { 慢: 30, 中: 90, 快: 220, 阵: 90 }[rhythm] : undefined;
  if (rate) {
    // By the clock, so a late timer does not slow it.
    const started = performance.now();
    for (let at = 0, due = 0; at < text.length && !aborted;) {
      const pause = rhythm === '阵' ? 0.7 + random() * 0.6 : 0.04 + random() * 0.06;
      const size = Math.max(1, Math.round(rate * pause));
      write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text.slice(at, at + size) } });
      at += size;
      due += size / rate;
      if (at < text.length) await new Promise(resolve => setTimeout(resolve, Math.max(0, due * 1000 - (performance.now() - started))));
    }
    return;
  }
  for (let at = 0; at < text.length && !aborted;) {
    const burst = random() < 0.15;
    const size = burst ? 60 + Math.floor(random() * 90) : 2 + Math.floor(random() * 14);
    const delta = text.slice(at, at + size);
    at += size;
    write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta } });
    await new Promise(resolve => setTimeout(resolve, burst ? 350 + random() * 400 : 30 + random() * 160));
  }
}

/// ORZEN_PI_ANSWERS: a JSON file of prompts and how to answer each, for made-up conversations shown
/// in screenshots: `{"<prompt>": {"tools": [["bash", {"command": "…"}], …], "answer": "…"}}`.
const scripted: Record<string, { tools?: [string, Record<string, unknown>][]; answer: string }> =
  process.env.ORZEN_PI_ANSWERS ? JSON.parse(readFileSync(process.env.ORZEN_PI_ANSWERS, 'utf8')) : {};

const codeCopyAnswer = [
  '短命令示例。',
  '',
  '```sh',
  "printf '%s' short-marker",
  '```',
  '',
  '长命令示例。',
  '',
  '```',
  "printf '%s' " + 'sample-word '.repeat(16) + 'end-marker',
  '```',
  '',
  '示例结束。'
].join('\n');

/// Turns run: tool calls are told apart by it, as an agent's ids differ from turn to turn and the
/// Host takes a repeated id for the same call.
let runs = 0;

async function run(text: string): Promise<void> {
  aborted = false;
  runs += 1;
  instant = text.includes('一次说完');
  const script = scripted[text.trim()];
  if (script) {
    write({ type: 'agent_start' });
    for (const [index, [toolName, args]] of (script.tools ?? []).entries()) {
      write({ type: 'tool_execution_start', toolCallId: `script_${runs}_${index}`, toolName, args });
      write({ type: 'tool_execution_end', toolCallId: `script_${runs}_${index}`, toolName, result: { content: [{ type: 'text', text: '' }] }, isError: false });
    }
    write({ type: 'message_start', message: { role: 'assistant', content: [] } });
    await streamLong(script.answer);
    write({ type: 'message_end', message: { role: 'assistant', provider: starting[0], model: starting[1], stopReason: 'stop', content: [{ type: 'text', text: script.answer }] } });
    write({ type: 'agent_settled', aborted });
    return;
  }
  // 连着 N 遍: long answers and ones with a table and code, one after another in a single answer,
  // for watching one arrive for a minute.
  const times = Number(/连着 (\d+) 遍/.exec(text)?.[1] ?? 0);
  const longText = text === '代码复制测试' ? codeCopyAnswer
    : times ? Array.from({ length: times }, (_, index) => (index % 2 ? tableAnswer : longAnswer)).join('\n\n')
    : text.includes('表格回答') ? tableAnswer : text.includes('长回答') ? longAnswer : null;
  const long = longText !== null;
  write({ type: 'agent_start' });
  // 先等 N 秒: nothing for a while, as an agent opening its session; what comes meanwhile joins the
  // turn ahead of its work, as the messages another conversation sends one after another do.
  const before = Number(/先等 (\d+) 秒/.exec(text.replace(/发给 [^\s：]+：[^\n]+/, ''))?.[1] ?? 0);
  if (before) await new Promise(resolve => setTimeout(resolve, before * 1000));
  // 中途压缩: it compacts itself within the turn, then works on until it is stopped, so the turn is
  // still running however long the Host takes to read what it holds; it holds less from then on.
  if (text.includes('中途压缩')) {
    write({ type: 'compaction_start', reason: 'threshold' });
    contextTokens = 300;
    write({ type: 'compaction_end', reason: 'threshold', result: { summary: 'lorem' } });
    while (!aborted) await new Promise(resolve => setTimeout(resolve, 20));
  }
  // 工作过程: as an agent at work says what it does between its tool calls, each said in pieces.
  if (text.includes('工作过程')) {
    const said = ['我先看一下提交记录里这次改了哪些文件，再决定从哪里开始检查。', '提交里改了正文的放出和淡入两处。接下来在模拟器里录一段，看看回到前台时是不是直接显示。'];
    for (const [index, words] of said.entries()) {
      write({ type: 'message_start', message: { role: 'assistant', content: [] } });
      await streamLong(words);
      write({ type: 'message_end', message: { role: 'assistant', provider: 'deepseek', model: 'deepseek-flash', stopReason: 'toolUse', content: [{ type: 'text', text: words }] } });
      write({ type: 'tool_execution_start', toolCallId: `work_${runs}_${index}`, toolName: 'bash', args: { command: 'ls' } });
      await new Promise(resolve => setTimeout(resolve, 1200));
      write({ type: 'tool_execution_end', toolCallId: `work_${runs}_${index}`, toolName: 'bash', result: { content: [{ type: 'text', text: 'a.txt' }] }, isError: false });
    }
    write({ type: 'message_start', message: { role: 'assistant', content: [] } });
    await streamLong('检查完了：两处都按预期工作。');
    write({ type: 'message_end', message: { role: 'assistant', provider: 'deepseek', model: 'deepseek-flash', stopReason: 'stop', content: [{ type: 'text', text: '检查完了：两处都按预期工作。' }] } });
    write({ type: 'agent_settled', aborted });
    return;
  }
  if (text.includes('几个工具')) {
    const calls: [string, Record<string, unknown>][] = [['bash', { command: 'ls' }], ['bash', { command: 'pwd' }], ['bash', { command: 'git status' }],
      ['Read', { file_path: 'a.txt' }], ['Grep', { pattern: 'abc' }], ['Glob', { pattern: '*.txt' }]];
    for (const [index, [toolName, args]] of calls.entries()) {
      write({ type: 'tool_execution_start', toolCallId: `call_${runs}_${index}`, toolName, args });
      write({ type: 'tool_execution_end', toolCallId: `call_${runs}_${index}`, toolName, result: { content: [{ type: 'text', text: 'a.txt' }] }, isError: false });
    }
  }
  const steps = Number(/先做 (\d+) 步/.exec(text)?.[1] ?? 0);
  for (let step = 0; step < steps && !aborted; step += 1) {
    if (step % 10 === 9) {
      write({ type: 'message_start', message: { role: 'assistant', content: [] } });
      write({ type: 'message_end', message: { role: 'assistant', provider: starting[0], model: starting[1], stopReason: 'toolUse', content: [{ type: 'text', text: `做到第 ${step} 步，接着往下。` }] } });
    }
    write({ type: 'tool_execution_start', toolCallId: `step_${runs}_${step}`, toolName: 'bash', args: { command: `echo ${step}` } });
    write({ type: 'tool_execution_end', toolCallId: `step_${runs}_${step}`, toolName: 'bash', result: { content: [{ type: 'text', text: `${step}\n` }] }, isError: false });
    // Some 200 a second, already far more than an agent does, so the Host gets to what else it is asked.
    if (step % 10 === 0) await new Promise(resolve => setTimeout(resolve, 50));
  }
  write({ type: 'message_start', message: { role: 'assistant', content: [] } });
  if (long) {
    await streamLong(longText!, /节奏 ([慢中快阵])/.exec(text)?.[1]);
    write({
      type: 'message_end',
      message: {
        role: 'assistant', provider: 'deepseek', model: 'deepseek-flash', stopReason: 'stop', content: [{ type: 'text', text: longText! }],
        usage: { input: 100, output: 400, cacheRead: 50, cacheWrite: 0, reasoning: 0, totalTokens: 550, cost: { total: 0.001 } }
      }
    });
    write({ type: 'agent_settled', aborted });
    return;
  }
  // What it sends is the other conversation's to do: its sleep and its answer are not this run's.
  const relayed = /发给 ([^\s：]+)：([^\n]+)/.exec(text);
  const own = relayed ? text.replace(relayed[0], '') : text;
  const said = own.split('回话：').slice(1).at(-1)?.split('\n')[0] ?? (process.env.ORZEN_TEST_ENGLISH ? `Got it: ${text}` : `收到：${text}`);
  write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: said } });
  write({
    type: 'message_end',
    message: {
      role: 'assistant', provider: 'deepseek', model: 'deepseek-flash', stopReason: /\bfail\b/.test(text) ? 'error' : 'toolUse',
      errorMessage: /\bfail\b/.test(text) ? '429 rate limit exceeded' : undefined,
      content: [{ type: 'thinking', thinking: text.split('思考：')[1] ?? '想一想' }, { type: 'text', text: said }],
      usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0, reasoning: 5, totalTokens: 170, cost: { total: 0.001 } }
    }
  });
  // In English (ORZEN_TEST_ENGLISH), “Run …” asks too, for the review video.
  if (process.env.ORZEN_PI_ASK === '1' || text.includes('请求授权') || (process.env.ORZEN_TEST_ENGLISH && /^Run /.test(text))) {
    // “请求授权：改 <文件>” or “读 <文件>” asks for that file instead of running ls.
    const file = /请求授权：([改读]) (\S+)/.exec(text);
    const asked = file ? { tool: file[1] === '改' ? 'edit' : 'read', input: { path: file[2] } } : { tool: 'bash', input: { command: 'ls' } };
    write({ type: 'extension_ui_request', id: 'd1', method: 'confirm', title: 'orzen:permission', message: JSON.stringify(asked) });
    const answer = await new Promise<Record<string, unknown>>(resolve => dialogs.set('d1', resolve));
    if (!answer.confirmed) {
      write({ type: 'agent_settled', aborted: false });
      return;
    }
  }
  if (text.includes('提问')) {
    // As an agent asks: two questions, four choices each, the descriptions long enough to wrap.
    const questions = process.env.ORZEN_TEST_ENGLISH ? [
      { question: 'What is this project mainly for? I will set the direction by it.', header: 'Direction', multiSelect: false, options: [
        { label: 'A command tool for developers', description: 'For agents or the command line: give instructions and line up tasks (the direction of the sketches)' },
        { label: 'A teaching platform', description: 'Courses, tutorials and guided learning' },
        { label: 'A prompt library', description: 'Collect, share and manage prompts and rules' },
        { label: 'Go with your judgment', description: 'I will design it as a developer tool and make three versions right away' }] },
      { question: 'Which database?', header: 'Database', multiSelect: false, options: [
        { label: 'SQLite', description: 'One file that travels with the app' },
        { label: 'Postgres', description: 'A service of its own, for many writers at once' },
        { label: 'DuckDB', description: 'Fast analytical queries, good for reports' },
        { label: 'No database yet', description: 'Keep it in JSON files and switch later' }] }
    ] : [
      { question: '这个项目主要是做什么的？我会按这个定方向。', header: '方向', multiSelect: false, options: [
        { label: 'AI / 开发者的指令工具', description: '面向 Agent 或命令行，用来下指令、编排任务（现有草图里的方向）' },
        { label: '教学 / 培训平台', description: '课程、教程、带人学习的“instruct”' },
        { label: '提示词 / 指令库', description: '收集、分享、管理 prompt 与规则' },
        { label: '先按你的判断做', description: '我按“给 AI 下指令”的开发者工具来设计，直接出三个方案' }] },
      { question: '用哪种数据库？', header: '数据库', multiSelect: false, options: [
        { label: 'SQLite', description: '单文件，随应用一起走' },
        { label: 'Postgres', description: '独立的服务，适合多人同时写' },
        { label: 'DuckDB', description: '分析查询快，适合报表' },
        { label: '先不用数据库', description: '用 JSON 文件存，以后再换' }] }
    ];
    write({ type: 'tool_execution_start', toolCallId: 'call_q', toolName: 'AskUserQuestion', args: { questions } });
    write({ type: 'extension_ui_request', id: 'q1', method: 'input', title: 'orzen:question', placeholder: JSON.stringify(questions) });
    const answer = await new Promise<Record<string, unknown>>(resolve => dialogs.set('q1', resolve));
    write({ type: 'tool_execution_end', toolCallId: 'call_q', toolName: 'AskUserQuestion', result: { content: [{ type: 'text', text: String(answer.value) }] }, isError: false });
    write({ type: 'agent_settled', aborted: false });
    return;
  }
  if (relayed) await callHostTool('conversation_send', { to: relayed[1]!, text: relayed[2]! });
  const retuned = /改设置 ([^\s：]+)：([^\n]+)/.exec(own);
  if (retuned) {
    const model = /模型=(\S+)/.exec(retuned[2]!)?.[1];
    const effort = /强度=(\S+)/.exec(retuned[2]!)?.[1];
    await callHostTool('team_set_agent', { conversation: retuned[1]!, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
  }
  const telling = /提醒你：([^。\n]+。?)/.exec(own);
  if (telling) await callHostTool('notify_user', { message: telling[1]! });
  if (own.includes('没有新内容')) await callHostTool('nothing_new', {});
  // 委派 <title>：<prompt>: a subagent on Pi that goes on after this turn ends, so its card shows.
  for (const [, title, prompt] of own.matchAll(/委派 ([^\s：]+)：([^\n]+)/g)) {
    await callHostTool('delegate_task', { agent: 'pi', title: title!, prompt: prompt!, wait: false });
  }
  write({ type: 'tool_execution_start', toolCallId: `call_${runs}_ls`, toolName: 'bash', args: { command: 'ls' } });
  write({ type: 'tool_execution_end', toolCallId: `call_${runs}_ls`, toolName: 'bash', result: { content: [{ type: 'text', text: 'a.txt' }] }, isError: false });
  const seconds = Number(/sleep (\d+)/.exec(own)?.[1] ?? 0);
  await new Promise(resolve => setTimeout(resolve, seconds * 1000));
  write({ type: 'agent_settled', aborted });
}

let hostCalls = 0;
/// One of the Host's own tools, by its tool server, as the bridge gives them to Pi.
async function callHostTool(name: string, args: Record<string, unknown>): Promise<void> {
  const servers = JSON.parse(process.env.ORZEN_MCP_SERVERS ?? '[]') as { name: string; url?: string }[];
  const url = servers.find(server => server.name === 'orzen')?.url;
  const id = `call_${name}_${++hostCalls}`;
  write({ type: 'tool_execution_start', toolCallId: id, toolName: name, args });
  const response = url ? await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  }) : null;
  const said = response ? await response.text() : 'no tool server';
  write({ type: 'tool_execution_end', toolCallId: id, toolName: name, result: { content: [{ type: 'text', text: said }] }, isError: !response?.ok });
}

// An extension's footer status, said as the session starts: before Pi answers anything.
write({ type: 'extension_ui_request', id: 's0', method: 'setStatus', statusKey: 'jb', statusText: '⚡ jb · default' });

/// Now, or that many seconds later.
const later = (seconds: number, then: () => void) => (seconds ? setTimeout(then, seconds * 1000) : then());

let buffer = '';
process.stdin.setEncoding('utf8').on('data', (chunk: string) => {
  buffer += chunk;
  for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
    const command = JSON.parse(buffer.slice(0, end)) as Record<string, any>;
    buffer = buffer.slice(end + 1);
    const respond = (data: unknown = null) => write({ id: command.id, type: 'response', command: command.type, success: true, data });
    switch (command.type) {
      case 'get_state': respond({ sessionId, args, model: { provider: starting[0], id: starting.slice(1).join('/') } }); break;
      case 'get_available_models': respond({ models: [
        { provider: 'deepseek', id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: true },
        // A model whose thinking cannot be turned off, with three levels, as a GLM configured in models.json.
        { provider: 'newapi', id: 'glm', name: 'GLM', reasoning: true, thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' } }
      ] }); break;
      // An extension's command, a prompt template and Skills, some said in English, as Pi lists them.
      case 'get_commands': respond({ commands: [
        { name: 'review', description: '审查', source: 'extension' },
        { name: 'release-notes', description: 'Write release notes from the commits since the last tag', source: 'prompt' },
        { name: 'skill:code-review', description: 'Review the current diff for correctness bugs', source: 'skill' },
        { name: 'skill:sign-ios-development-app', description: 'Sign, install and verify an iOS development app on a registered iPhone', source: 'skill' },
        { name: 'skill:simplify', description: 'Review the changed code for reuse and simplification', source: 'skill' }
      ] }); break;
      case 'get_session_stats': respond({ contextUsage: { tokens: contextTokens, contextWindow: 128000 } }); break;
      case 'get_fork_messages': respond({ messages: userEntries.map(entryId => ({ entryId, text: '' })) }); break;
      case 'prompt':
        // The bridge's `/reload`, as Pi runs an extension command: handled, with no run.
        if (command.message === '/reload') { respond({ disposition: 'handled' }); break; }
        if (command.message === '/jb') {
          write({ type: 'extension_ui_request', id: 's1', method: 'setStatus', statusKey: 'jb' });
          respond({ disposition: 'handled' });
          break;
        }
        // An extension command that answers with a notice, as Pi's `/mcp` does in RPC mode.
        if (command.message === '/mcp') {
          write({ type: 'extension_ui_request', id: 'n1', method: 'notify', message: 'rea: connected, 229 tools (codemode)', notifyType: 'info' });
          respond({ disposition: 'handled' });
          break;
        }
        userEntries.push(`entry-${userEntries.length}`);
        later(Number(/慢启动 (\d+) 秒/.exec(String(command.message))?.[1] ?? 0), () => {
          respond({ disposition: 'started' });
          void run(String(command.message));
        });
        break;
      case 'fork': case 'clone':
        later(Number(process.env.ORZEN_PI_FORK_SECONDS ?? 0), () => write({ id: command.id, type: 'response', command: command.type, success: false, error: 'unknown' }));
        break;
      case 'steer': userEntries.push(`entry-${userEntries.length}`); respond({ disposition: 'queued' }); write({ type: 'queue_update', steering: [command.message], followUp: [] }); break;
      case 'abort': aborted = true; respond(); break;
      case 'set_model': respond({ provider: command.provider, id: command.modelId }); break;
      case 'set_thinking_level': respond(); break;
      case 'extension_ui_response': dialogs.get(command.id)?.(command); break;
      default: write({ id: command.id, type: 'response', command: command.type, success: false, error: 'unknown' });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
