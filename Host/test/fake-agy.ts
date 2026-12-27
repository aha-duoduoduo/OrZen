// A stand-in for `agy acp`, Antigravity's ACP server, for the Host's tests: it answers as 1.5.17
// does where the Host does something of its own for it. It writes what the session was opened
// with to $FAKE_AGY_LOG. A message with 提问 asks through a permission request with an
// `interaction_` ID; 步骤 reports a checklist by the `update_steps` tool; 慢 waits for a message
// sent during the turn, which agy takes as one more prompt, and both prompts answer once that
// work is done; 记得 answers with every message its session was told, as it is after a fork cut at a
// message (1.5.29: `_meta.jetbrains.air.fork.messageId`); 验证 answers as agy does while the account is to be verified. FAKE_AGY_SIGNED_OUT=1 refuses sessions as agy does before a sign-in.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { AgentSideConnection, ndJsonStream, RequestError, type SessionConfigOption } from '@agentclientprotocol/sdk';

const log = (record: unknown) => { if (process.env.FAKE_AGY_LOG) appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(record)}\n`); };
const EFFORTS: Record<string, string[]> = { 'gemini-flash': ['low', 'high'], 'gemini-pro': ['low', 'medium', 'high', 'max'] };
let model = 'gemini-flash';
// FAKE_AGY_NO_MODELS=1: no models, as 1.5.25 reports when it cannot reach Google for them.
const options = (): SessionConfigOption[] => process.env.FAKE_AGY_NO_MODELS === '1' ? [] : [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: Object.keys(EFFORTS).map(value => ({ value, name: value })) },
  { id: 'thinking', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: EFFORTS[model]![0]!, options: EFFORTS[model]!.map(value => ({ value, name: value })) }
];
const told = (): Record<string, { text: string; messageId: string }[]> => {
  const file = `${process.env.FAKE_AGY_LOG}.sessions`;
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
};
const tell = (sessionId: string, turns: { text: string; messageId: string }[]) => writeFileSync(`${process.env.FAKE_AGY_LOG}.sessions`, JSON.stringify({ ...told(), [sessionId]: turns }));
const forks = (): { sessionId: string; cwd: string; title: string; updatedAt: string }[] => {
  const file = `${process.env.FAKE_AGY_LOG}.forks`;
  return process.env.FAKE_AGY_LOG && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
};
const recordFork = (entry: { sessionId: string; cwd: string; title: string; updatedAt: string }) => {
  if (process.env.FAKE_AGY_LOG) writeFileSync(`${process.env.FAKE_AGY_LOG}.forks`, JSON.stringify([...forks(), entry]));
};
let waiting: ((text: string) => void) | null = null;

const stream = ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
const hasHistory = process.env.FAKE_AGY_NO_HISTORY !== '1';
const historyRoot = process.env.FAKE_AGY_HISTORY_ROOT || '/tmp';
const ignoreFolder = process.env.FAKE_AGY_IGNORE_DIR || '';
const encodedChat = `${historyRoot}/OrZen%20Chats/chat-1`;
const projectFolder = `${historyRoot}/project-a`;

const savedSessions = [
  ...(process.env.FAKE_AGY_MEDIA ? [{ sessionId: 'agy-media', cwd: process.env.FAKE_AGY_MEDIA, title: '图片', updatedAt: '2026-11-21T10:00:00Z' }] : []),
  { sessionId: 'agy-old', cwd: projectFolder, title: '旧项目对话', updatedAt: '2026-11-20T10:00:00Z' },
  { sessionId: 'agy-chat', cwd: encodedChat, title: '带空格路径的聊天', updatedAt: '2026-12-01T12:00:00Z' },
  ...(ignoreFolder ? [{ sessionId: 'agy-quota', cwd: ignoreFolder, title: 'API Quota Limits', updatedAt: '2026-12-02T01:00:00Z' }] : [])
];

new AgentSideConnection(client => ({
  initialize: async () => ({
    protocolVersion: 1,
    agentInfo: { name: 'Antigravity ACP Server', version: process.env.FAKE_AGY_VERSION || '1.5.19' },
    agentCapabilities: {
      ...(hasHistory ? { loadSession: true } : {}),
      sessionCapabilities: { resume: {}, fork: {}, ...(hasHistory ? { list: {}, load: {}, close: {} } : {}), ...(process.env.FAKE_AGY_DELETE === '1' ? { delete: {} } : {}) },
      promptCapabilities: { image: true },
      _meta: { antigravity: { systemPrompt: { append: true } } }
    },
    authMethods: []
  }),
  newSession: async params => {
    if (process.env.FAKE_AGY_SIGNED_OUT === '1') throw RequestError.authRequired();
    log({ newSession: { mcpServers: params.mcpServers, _meta: params._meta ?? null }, args: process.argv.slice(2), compactAt: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? null });
    return { sessionId: 'agy-session-1', configOptions: options(), modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] } };
  },
  resumeSession: async params => {
    log({ resumeSession: { sessionId: params.sessionId, cwd: params.cwd }, pid: process.pid, compactAt: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? null });
    if (params.sessionId === process.env.FAKE_AGY_UNKNOWN) throw RequestError.resourceNotFound(params.sessionId);
    return { configOptions: options() };
  },
  unstable_forkSession: async params => {
    const turns = told()[params.sessionId] ?? [];
    if (turns.some(turn => turn.text.includes('用过子代理'))) {
      throw new RequestError(-32603, 'forking is not supported for conversations that have invoked subagents');
    }
    const { messageId } = (params._meta as { jetbrains?: { air?: { fork?: { messageId?: string } } } } | undefined)?.jetbrains?.air?.fork ?? {};
    const cut = messageId === undefined ? turns.length : turns.findIndex(turn => turn.messageId === messageId) + 1;
    if (messageId !== undefined && !cut) throw RequestError.invalidParams(undefined, `fork point message "${messageId}" is not a message of this agent`);
    const sessionId = `${params.sessionId}~${cut}`;
    tell(sessionId, turns.slice(0, cut));
    recordFork({ sessionId, cwd: params.cwd, title: '复述副本', updatedAt: '2026-12-16T12:00:00Z' });
    log({ forkSession: { sessionId: params.sessionId, cwd: params.cwd, messageId: messageId ?? null }, pid: process.pid, conversation: process.env.ORZEN_CONVERSATION_ID });
    return { sessionId, configOptions: options() };
  },
  listSessions: async params => {
    if (process.env.FAKE_AGY_SIGNED_OUT === '1') throw RequestError.authRequired();
    log({ listSessions: { cwd: params.cwd ?? null, cursor: params.cursor ?? null } });
    const pages = Number(process.env.FAKE_AGY_PAGES ?? 0);
    if (pages) {
      const page = params.cursor ? Number(params.cursor.slice('page-'.length)) : 0;
      const sessions = [0, 1, 2].map(index => {
        const number = page * 3 + index;
        return { sessionId: `agy-${number}`, cwd: historyRoot, title: `lorem ${number}`, updatedAt: new Date(Date.UTC(2026, 0, 1) + number * 60_000).toISOString() };
      });
      if (process.env.FAKE_AGY_SAME_CURSOR === '1') return { sessions, nextCursor: 'page-1' };
      return { sessions, ...(page + 1 < pages ? { nextCursor: `page-${page + 1}` } : {}) };
    }
    // Mirror real agy 1.5.19: ignore cwd filter and paginate with oldest-first ordering.
    const all = [...savedSessions, ...forks()];
    if (!params.cursor) return { sessions: all.slice(0, 1), nextCursor: 'page-2' };
    return { sessions: all.slice(1) };
  },
  loadSession: async params => {
    log({ loadSession: { sessionId: params.sessionId, cwd: params.cwd, mcpServers: params.mcpServers } });
    if (!existsSync(params.cwd)) throw new Error(`no such folder: ${params.cwd}`);
    const send = (update: Parameters<typeof client.sessionUpdate>[0]['update']) => client.sessionUpdate({ sessionId: params.sessionId, update });
    if (params.sessionId === 'agy-old') {
      await send({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '先帮我' } });
      await send({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '查一下文件' } });
      await send({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先看目录' } });
      await send({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Read a.txt', kind: 'read', status: 'in_progress', locations: [{ path: `${projectFolder}/a.txt` }] });
      await send({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', rawOutput: 'hello' });
      await send({ sessionUpdate: 'tool_call', toolCallId: 'steps1', title: 'Run update_steps', kind: 'other', status: 'completed', rawInput: { steps: [{ title: '读文件', status: 'done' }] } });
      await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '文件内容是 hello' } });
      await send({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '继续问个问题' } });
      await send({ sessionUpdate: 'tool_call', toolCallId: 'ask1', title: 'Run ask_question', kind: 'other', status: 'completed', rawInput: { questions: [{ question: '选哪项？', options: ['甲', '乙'], is_multi_select: false }] } });
      await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n选哪项？\n- [1] 甲\n- [2] 乙\n' } });
    } else if (params.sessionId === 'agy-media') {
      await send({ sessionUpdate: 'user_message_chunk', messageId: 'm1', content: { type: 'image', mimeType: 'image/png', data: Buffer.from('png').toString('base64') } });
      await send({ sessionUpdate: 'user_message_chunk', messageId: 'm1', content: { type: 'resource_link', uri: 'file:///tmp/lorem.pdf', name: 'lorem.pdf' } });
      await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '看到了' } });
      await send({ sessionUpdate: 'user_message_chunk', messageId: 'm2', content: { type: 'text', text: '乙' } });
      await send({ sessionUpdate: 'user_message_chunk', messageId: 'm3', content: { type: 'text', text: '丙' } });
      await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好' } });
    } else if (params.sessionId === 'agy-chat') {
      await send({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '随便聊聊' } });
      await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的，聊什么？' } });
    }
    return { configOptions: options() };
  },
  deleteSession: async params => {
    log({ deleteSession: { sessionId: params.sessionId } });
    return {};
  },
  closeSession: async params => {
    log({ closeSession: { sessionId: params.sessionId } });
    return {};
  },
  setSessionMode: async params => {
    log({ mode: params.modeId });
    await client.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: params.modeId } });
    return {};
  },
  setSessionConfigOption: async params => {
    log({ configOption: { id: params.configId, value: params.value } });
    if (params.configId === 'model') {
      const wanted = String(params.value);
      if (!Object.hasOwn(EFFORTS, wanted)) throw RequestError.invalidParams(undefined, `Unknown model ID: ${wanted}`);
      model = wanted;
    } else if (params.configId === 'thinking') {
      const wanted = String(params.value);
      if (!EFFORTS[model]!.includes(wanted)) throw RequestError.invalidParams(undefined, `Thinking level "${wanted}" is not offered for model "${model}"`);
    }
    return { configOptions: options() };
  },
  authenticate: async () => ({}),
  cancel: async () => undefined,
  prompt: async params => {
    const text = params.prompt.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
    const before = told()[params.sessionId] ?? [];
    const messageId = `step-${before.length * 2 + 1}`;
    tell(params.sessionId, [...before, { text, messageId }]);
    const say = (words: string) => client.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: words } } });
    if (waiting) {
      waiting(text);
      waiting = null;
      return { stopReason: 'end_turn' };
    }
    if (text.includes('问我')) {
      // 1.5.17 asks by its tool and ends the turn; the next message is the answer.
      await client.sessionUpdate({ sessionId: params.sessionId, update: {
        sessionUpdate: 'tool_call', toolCallId: 'call_ask', title: 'Run ask_question', kind: 'other', status: 'pending',
        rawInput: { questions: [{ question: 'Which color?', options: ['red', 'blue'], is_multi_select: false }] }
      } });
      await client.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_ask', status: 'completed' } });
      await say('\nWhich color?\n- [1] red');
      await say('\n- [2] blue\n');
    } else if (text.includes('提问')) {
      const answer = await client.requestPermission({
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'interaction_1', title: '用哪种颜色？' },
        options: [{ optionId: 'opt-red', name: '红色', kind: 'allow_once' }, { optionId: 'opt-blue', name: '蓝色', kind: 'allow_once' }]
      });
      await say(`选了 ${answer.outcome.outcome === 'selected' ? answer.outcome.optionId : '没有选'}`);
    } else if (text.includes('步骤')) {
      const steps = [{ title: '读代码', status: 'done' }, { title: '改代码', status: 'in_progress' }, { title: '跑测试', status: 'pending' }];
      await client.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'call_steps', title: 'Run update_steps', kind: 'other', status: 'pending', rawInput: { steps } } });
      await client.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_steps', status: 'completed' } });
      await say('列好了');
    } else if (text.includes('借用方的工具')) {
      // An MCP tool call as 1.6.0 asks for it (2026-12-18).
      const answers: string[] = [];
      const calls: [string, Record<string, unknown>][] = [['Read', { file_path: '/b/p/a.txt' }], ['Write', { file_path: '/b/p/a.txt', content: 'x' }], ['Bash', { command: 'ls' }]];
      for (const [tool, input] of calls) {
        const answer = await client.requestPermission({
          sessionId: params.sessionId,
          toolCall: { toolCallId: `call_${tool}`, title: 'MCP Tool', kind: 'other', rawInput: { Arguments: input, ServerName: 'machine', ToolName: tool } },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }]
        });
        answers.push(`${tool}=${answer.outcome.outcome === 'selected' ? answer.outcome.optionId : '取消'}`);
      }
      await say(`审批：${answers.join('，')}`);
    } else if (text.includes('写两个文件')) {
      const answers: string[] = [];
      for (const name of ['one.txt', 'two.txt']) {
        const answer = await client.requestPermission({
          sessionId: params.sessionId,
          toolCall: { toolCallId: `call_${name}`, title: `File ${name}`, kind: 'edit' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }]
        });
        answers.push(answer.outcome.outcome === 'selected' ? answer.outcome.optionId : '取消');
      }
      await say(`审批：${answers.join('，')}`);
    } else if (text.includes('写文件')) {
      const answer = await client.requestPermission({
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'call_write', title: 'File notes.txt', kind: 'edit' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }]
      });
      await say(`审批：${answer.outcome.outcome === 'selected' ? answer.outcome.optionId : '取消'}`);
    } else if (text.includes('Another AI agent takes this conversation over')) {
      const delay = Number(process.env.FAKE_AGY_SUMMARY_DELAY_MS ?? 0);
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      if (process.env.FAKE_AGY_SUMMARY_TRIES_TOOL === '1') {
        const answer = await client.requestPermission({
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'call_summary_cmd', title: 'echo forbidden', kind: 'execute' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }]
        });
        log({ summaryToolOutcome: answer.outcome });
      }
      await say(`复述：${before.map(turn => turn.text).join('；')}`);
    } else if (text.includes('记得')) {
      await say(`记得：${before.map(turn => turn.text).join('、')}`);
    } else if (text.includes('验证')) {
      // What 1.5.17 answers while Google wants the account verified.
      await say('\n⚠ Verification Required\n');
    } else if (text.includes('慢')) {
      await say('开始做');
      const steered = await new Promise<string>(resolve => { waiting = resolve; });
      await say(`收到插话：${steered}`);
    } else {
      await say(`收到：${text}`);
    }
    return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
  }
}), stream);
