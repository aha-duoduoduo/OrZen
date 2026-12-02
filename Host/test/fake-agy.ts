// A stand-in for `agy acp`, Antigravity's ACP server, for the Host's tests: it answers as 1.5.17
// does where the Host does something of its own for it. It writes what the session was opened
// with to $FAKE_AGY_LOG. A message with 提问 asks through a permission request with an
// `interaction_` ID; 步骤 reports a checklist by the `update_steps` tool; 慢 waits for a message
// sent during the turn, which agy takes as one more prompt, and both prompts answer once that
// work is done; 验证 answers as agy does while the account is to be verified. FAKE_AGY_SIGNED_OUT=1 refuses sessions as agy does before a sign-in.
import { appendFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { AgentSideConnection, ndJsonStream, RequestError, type SessionConfigOption } from '@agentclientprotocol/sdk';

const log = (record: unknown) => { if (process.env.FAKE_AGY_LOG) appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify(record)}\n`); };
const EFFORTS: Record<string, string[]> = { 'gemini-flash': ['low', 'high'], 'gemini-pro': ['low', 'medium', 'high', 'max'] };
let model = 'gemini-flash';
const options = (): SessionConfigOption[] => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: Object.keys(EFFORTS).map(value => ({ value, name: value })) },
  { id: 'thinking', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: EFFORTS[model]![0]!, options: EFFORTS[model]!.map(value => ({ value, name: value })) }
];
/// The prompt waiting for a message sent mid-turn.
let waiting: ((text: string) => void) | null = null;

const stream = ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
const hasHistory = process.env.FAKE_AGY_NO_HISTORY !== '1';
const historyRoot = process.env.FAKE_AGY_HISTORY_ROOT || '/tmp';
const ignoreFolder = process.env.FAKE_AGY_IGNORE_DIR || '';
const encodedChat = `${historyRoot}/OrZen%20Chats/chat-1`;
const projectFolder = `${historyRoot}/project-a`;

const savedSessions = [
  { sessionId: 'agy-old', cwd: projectFolder, title: '旧项目对话', updatedAt: '2026-11-20T10:00:00Z' },
  { sessionId: 'agy-chat', cwd: encodedChat, title: '带空格路径的聊天', updatedAt: '2026-12-01T12:00:00Z' },
  ...(ignoreFolder ? [{ sessionId: 'agy-quota', cwd: ignoreFolder, title: 'API Quota Limits', updatedAt: '2026-12-02T01:00:00Z' }] : [])
];

new AgentSideConnection(client => ({
  initialize: async () => ({
    protocolVersion: 1,
    agentInfo: { name: 'Antigravity ACP Server', version: '1.5.19' },
    agentCapabilities: {
      ...(hasHistory ? { loadSession: true } : {}),
      sessionCapabilities: { resume: {}, ...(hasHistory ? { list: {}, load: {}, close: {} } : {}) },
      promptCapabilities: { image: true },
      _meta: { antigravity: { systemPrompt: { append: true } } }
    },
    authMethods: []
  }),
  newSession: async params => {
    if (process.env.FAKE_AGY_SIGNED_OUT === '1') throw RequestError.authRequired();
    log({ newSession: { mcpServers: params.mcpServers, _meta: params._meta ?? null } });
    return { sessionId: 'agy-session-1', configOptions: options(), modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] } };
  },
  resumeSession: async params => {
    log({ resumeSession: { sessionId: params.sessionId, cwd: params.cwd } });
    return { configOptions: options() };
  },
  listSessions: async params => {
    if (process.env.FAKE_AGY_SIGNED_OUT === '1') throw RequestError.authRequired();
    log({ listSessions: { cwd: params.cwd ?? null, cursor: params.cursor ?? null } });
    // Mirror real agy 1.5.19: ignore cwd filter and paginate with oldest-first ordering.
    if (!params.cursor) return { sessions: savedSessions.slice(0, 1), nextCursor: 'page-2' };
    return { sessions: savedSessions.slice(1) };
  },
  loadSession: async params => {
    log({ loadSession: { sessionId: params.sessionId, cwd: params.cwd, mcpServers: params.mcpServers } });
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
    } else if (params.sessionId === 'agy-chat') {
      await send({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '随便聊聊' } });
      await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的，聊什么？' } });
    }
    return { configOptions: options() };
  },
  closeSession: async params => {
    log({ closeSession: { sessionId: params.sessionId } });
    return {};
  },
  setSessionMode: async params => {
    log({ mode: params.modeId });
    return {};
  },
  setSessionConfigOption: async params => {
    if (params.configId === 'model') model = String(params.value);
    return { configOptions: options() };
  },
  authenticate: async () => ({}),
  cancel: async () => undefined,
  prompt: async params => {
    const text = params.prompt.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
    const say = (words: string) => client.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: words } } });
    if (waiting) {
      // agy takes a prompt sent during a turn into it.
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
      // Its later updates name the call alone.
      await client.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_ask', status: 'completed' } });
      // And writes it out, split as a stream may split it.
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
    } else if (text.includes('写文件')) {
      const answer = await client.requestPermission({
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'call_write', title: 'File notes.txt', kind: 'edit' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }]
      });
      await say(`审批：${answer.outcome.outcome === 'selected' ? answer.outcome.optionId : '取消'}`);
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
