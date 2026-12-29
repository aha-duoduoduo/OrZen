import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CodexAppServer } from '../src/agents/codex/client.ts';
import { generateOnce, summarizeThread } from '../src/agents/codex/commands.ts';
import { resetTime } from '../src/agents/codex/limits.ts';
import { lentThread } from '../src/agents/codex/remote.ts';
import { itemEvent, subagentTaskName, todoEvent, turnEnded } from '../src/agents/codex/mapping.ts';
import { CodexSession, type CodexSessionState } from '../src/agents/codex/session.ts';
import type { AgentEvent } from '../src/contracts/agents.ts';

test('Codex items become Host items of their kind, named by thread and item', () => {
  assert.deepEqual(itemEvent('t1', { type: 'agentMessage', id: 'm1', text: '完成了', phase: 'final_answer' }, 'completed'), {
    type: 'item', nativeId: 't1:m1', kind: 'assistant', status: 'completed', data: { text: '完成了', phase: 'final' }
  });
  const command = itemEvent('t1', { type: 'commandExecution', id: 'c1', command: 'ls', cwd: '/tmp', status: 'declined', aggregatedOutput: '', exitCode: 1 }, 'completed');
  assert.deepEqual([command?.kind, command?.status, command?.data.command, command?.data.exitCode], ['command', 'failed', 'ls', 1]);
  const edit = itemEvent('t1', {
    type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path: '/tmp/a.txt', kind: { type: 'add' }, diff: '+hello' }]
  }, 'completed');
  assert.deepEqual(edit?.data.changes, [{ path: '/tmp/a.txt', kind: 'add', diff: '+hello' }]);
  assert.equal(itemEvent('t1', { type: 'webSearch', id: 'w1', query: 'acp' }, 'completed')?.kind, 'web');
  assert.equal(itemEvent('t1', { type: 'collabAgentToolCall', id: 's1', tool: 'spawn', prompt: '查一下', status: 'inProgress' }, 'started')?.kind, 'subagent');
  const waited = itemEvent('t1', {
    type: 'collabAgentToolCall', id: 's2', tool: 'wait', status: 'completed', senderThreadId: 't1', receiverThreadIds: ['t2'],
    agentsStates: { t2: { status: 'completed', message: '查完了' } }
  }, 'completed');
  assert.deepEqual(waited?.type === 'item' && [waited.data.receivers, waited.data.states], [['t2'], { t2: { status: 'completed', message: '查完了' } }]);
  assert.equal(itemEvent('t1', { type: 'userMessage', id: 'u1', content: [] }, 'completed'), null);
  assert.equal(itemEvent('t1', { type: 'contextCompaction', id: 'k1' }, 'started')?.status, 'running', '压缩开始就显示');
  const screenshot = itemEvent('t1', {
    type: 'mcpToolCall', id: 'p1', server: 'browser', tool: 'shot', status: 'completed', arguments: {},
    result: { content: [{ type: 'text', text: `{"url":"data:image/jpeg;base64,${'A'.repeat(400)}"}` }, { type: 'image', data: 'B'.repeat(400), mimeType: 'image/png' }] }
  }, 'completed');
  assert.equal(screenshot?.data.output, '{"url":"data:image/jpeg;base64,…"}');
  const shown = itemEvent('t1', {
    type: 'mcpToolCall', id: 'p2', server: 'repl', tool: 'js', status: 'completed', arguments: {},
    result: { content: [{ type: 'text', text: `{"content":[{"type":"image","data":"${'C'.repeat(3000)}"}]}` }] }
  }, 'completed');
  assert.equal(shown?.data.output, '{"content":[{"type":"image","data":"…"}]}');
});

test('a step Codex has in progress is the todo list\'s current one', () => {
  const event = todoEvent('t1', { turnId: 'u1', plan: [{ step: '甲', status: 'completed' }, { step: '乙', status: 'inProgress' }, { step: '丙', status: 'pending' }] });
  assert.deepEqual((event.data as { entries: unknown }).entries, [
    { text: '甲', status: 'completed' }, { text: '乙', status: 'in_progress' }, { text: '丙', status: 'pending' }
  ]);
});

test('a failed turn says what kind of failure it was', () => {
  const usage = [{ model: 'gpt', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUSD: null, requests: 1 }];
  assert.deepEqual(turnEnded({ id: 'turn-1', status: 'failed', durationMs: 1200, error: { message: '额度用完', codexErrorInfo: 'usageLimitExceeded' } }, usage, '2026-10-20T03:00:00.000Z'), {
    type: 'turnEnded', status: 'failed', usage, durationMs: 1200, nativeTurnId: 'turn-1',
    failure: { class: 'usage_limit', message: '额度用完', code: 'usageLimitExceeded', resetAt: '2026-10-20T03:00:00.000Z' }
  });
  const disconnected = turnEnded({ status: 'failed', error: { message: '断开', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } } }, null, null);
  assert.equal(disconnected.type === 'turnEnded' && disconnected.failure?.class, 'transport');
  const sealed = turnEnded({ status: 'failed', error: { message: 'The encrypted content for item rs_1 could not be verified.' } }, null, null);
  assert.equal(sealed.type === 'turnEnded' && sealed.failure?.class, 'session', '这段历史换谁发都一样');
});

test('a used-up limit resets when its latest full window does', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.equal(resetTime([{ limitId: 'codex', primary: { usedPercent: 100, resetsAt: now + 60 }, secondary: { usedPercent: 100, resetsAt: now + 3600 } }]),
    new Date((now + 3600) * 1000).toISOString());
  assert.equal(resetTime([{ limitId: 'codex', primary: { usedPercent: 40, resetsAt: now } }]), null);
  assert.equal(resetTime([{ limitId: 'other', primary: { usedPercent: 100, resetsAt: now } }]), null);
});

function fakeServer() {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const responses: { id: number | string; result: unknown }[] = [];
  const server = {
    alive: true,
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      return method === 'turn/start' ? { turn: { id: 'turn-1' } } : {};
    },
    respond: (id: number | string, result: unknown) => responses.push({ id, result }),
    respondError: () => undefined
  };
  return { server: server as unknown as CodexAppServer, requests, responses };
}

function session(server: CodexAppServer, events: AgentEvent[], fields: Partial<CodexSessionState> = {}) {
  return new CodexSession({
    threadId: 't1', cwd: '/tmp', server, emit: event => events.push(event), log: () => undefined, onClose: () => undefined,
    threadModel: 'gpt-default', model: null, effort: null, fast: false, fastTier: async () => null, trustedServers: new Set(['orzen']),
    usageLimitReset: async () => '2026-10-20T03:00:00.000Z', ...fields
  });
}

test('each turn names its speed on a model with a faster tier, and none on one without', async () => {
  const { server, requests } = fakeServer();
  const codex = session(server, [], { model: 'gpt-x', fast: true, fastTier: async model => model === 'gpt-x' ? 'priority' : null });
  await codex.send({ messageId: 'u1', text: '快一点', context: [], attachments: [] });
  assert.equal(requests[0]?.params.serviceTier, 'priority');
  await codex.update({ fast: false });
  await codex.send({ messageId: 'u2', text: '标准速度', context: [], attachments: [] });
  assert.equal(requests[1]?.params.serviceTier, 'default');
  await codex.update({ model: 'other', fast: true });
  await codex.send({ messageId: 'u3', text: '没有快速档', context: [], attachments: [] });
  assert.equal('serviceTier' in (requests[2]?.params ?? {}), false);
});

// 0.174.0, 2026-12-09: Codex shows a tool call only once it is written, and a message steered in
// before then ends the model's response there: the call half written is dropped without a word to
// the model, which writes it over from the start (a 200-line file, 283 tokens in).
test('a message joining while Codex works unseen waits for its next item, and goes at once while one runs', async () => {
  const { server, requests } = fakeServer();
  const codex = session(server, []);
  const steers = () => requests.filter(request => request.method === 'turn/steer').map(request => request.params.clientUserMessageId);
  await codex.send({ messageId: 'u1', text: 'zebra', context: [], attachments: [] });
  codex.handleNotification('item/started', { item: { type: 'agentMessage', id: 'm1', text: '' } });
  codex.handleNotification('item/completed', { item: { type: 'agentMessage', id: 'm1', text: 'apple' } });
  await codex.steer({ messageId: 'u2', text: 'quartz', attachments: [], context: [] });
  assert.deepEqual(steers(), [], 'not while the model writes unseen');
  codex.handleNotification('item/started', { item: { type: 'fileChange', id: 'f1', changes: [] } });
  assert.deepEqual(steers(), ['u2']);
  await codex.steer({ messageId: 'u3', text: 'kiwi', attachments: [], context: [] });
  assert.deepEqual(steers(), ['u2', 'u3'], 'at once while a tool runs');
  codex.handleNotification('item/completed', { item: { type: 'fileChange', id: 'f1', changes: [] } });
  await codex.steer({ messageId: 'u4', text: 'plum', attachments: [], context: [] });
  codex.handleNotification('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
  await new Promise(resolve => setTimeout(resolve, 10));
  const started = requests.filter(request => request.method === 'turn/start').map(request => request.params.clientUserMessageId);
  assert.deepEqual(started, ['u1', 'u4'], 'one still waiting as the turn ends goes on in a turn of its own');
});

// 2026-12-28: a stop named only the last of them, and what the first had started went on.
test('a stop ends the work of each of Codex\'s turns that one turn went on in, and no message begins another', async () => {
  const { server, requests } = fakeServer();
  const stopped: string[][] = [];
  const codex = session(server, [], { stopWork: async turns => { stopped.push([...turns]); } });
  await codex.send({ messageId: 'u1', text: 'zebra', context: [], attachments: [] });
  codex.handleNotification('turn/started', { turn: { id: 'turn-1' } });
  codex.handleNotification('turn/started', { turn: { id: 'turn-2' } });
  await codex.steer({ messageId: 'u2', text: 'quartz', attachments: [], context: [] });
  const stopping = codex.interrupt();
  codex.handleNotification('turn/completed', { turn: { id: 'turn-2', status: 'completed' } });
  await stopping;
  assert.deepEqual(stopped.at(-1), ['turn-1', 'turn-2']);
  assert.equal(requests.filter(request => request.method === 'turn/start').length, 1);
});

// A message kept for Codex's next item was dropped when the turn failed first, though it had been
// reported as joined, and the next turn went on without it.
test('a message kept for Codex\'s next item stays unread when the turn fails before it went, and is read once it goes', async () => {
  const { server, requests } = fakeServer();
  const events: AgentEvent[] = [];
  const codex = session(server, events);
  const reads = () => events.flatMap(event => event.type === 'messageRead' ? [[event.messageId, event.read]] : []);
  await codex.send({ messageId: 'u1', text: 'zebra', context: [], attachments: [] });
  await codex.steer({ messageId: 'u2', text: 'quartz', attachments: [], context: [] });
  codex.handleNotification('item/started', { item: { type: 'fileChange', id: 'f1', changes: [] } });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(reads(), [['u2', false], ['u2', true]]);
  codex.handleNotification('item/completed', { item: { type: 'fileChange', id: 'f1', changes: [] } });
  await codex.steer({ messageId: 'u3', text: 'plum', attachments: [], context: [] });
  codex.handleNotification('turn/completed', { turn: { id: 'turn-1', status: 'failed' } });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(reads().slice(2), [['u3', false]]);
  assert.deepEqual(requests.filter(request => request.method === 'turn/start').map(request => request.params.clientUserMessageId), ['u1']);
});

test('a turn carries context first, a steering message names the running turn, and answers go back in Codex terms', async () => {
  const { server, requests, responses } = fakeServer();
  const events: AgentEvent[] = [];
  const codex = session(server, events, { model: 'gpt-x', effort: 'low' });
  await codex.send({ messageId: 'u1', text: '开始', context: ['之前的事'], attachments: [{ id: 'a', name: '图.png', mimeType: 'image/png', path: '/tmp/图.png' }] });
  assert.deepEqual(requests[0]?.params.input, [
    { type: 'text', text: '之前的事', text_elements: [] },
    { type: 'localImage', path: '/tmp/图.png' },
    { type: 'text', text: '开始', text_elements: [] }
  ]);
  assert.equal(requests[0]?.params.model, 'gpt-x');
  codex.handleNotification('item/started', { item: { type: 'agentMessage', id: 'm1', text: '' } });
  await codex.steer({ messageId: 'u2', text: '改一下', attachments: [], context: [] });
  assert.equal(requests[1]?.params.expectedTurnId, 'turn-1');

  codex.handleRequest({ id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 't1', itemId: 'c1', command: 'rm -rf build' } });
  const approval = events.find(event => event.type === 'request');
  assert.ok(approval?.type === 'request' && approval.data.request === 'permission');
  assert.deepEqual([approval.data.action, approval.data.toolItemId], ['command', 't1:c1']);
  approval.respond({ decision: 'allowForSession' });
  assert.deepEqual(responses[0], { id: 7, result: { decision: 'acceptForSession' } });

  codex.handleRequest({ id: 8, method: 'mcpServer/elicitation/request', params: { threadId: 't1', serverName: 'orzen', mode: 'form' } });
  assert.deepEqual(responses[1], { id: 8, result: { action: 'accept', content: {}, _meta: null } });
  codex.handleRequest({
    id: 9, method: 'mcpServer/elicitation/request',
    params: {
      threadId: 't1', serverName: 'github', mode: 'form', message: '选择仓库',
      requestedSchema: { properties: { repo: { type: 'string', enum: ['a', 'b'], enumNames: ['仓库 A', '仓库 B'] }, private: { type: 'boolean' }, note: { type: 'string' } } }
    }
  });
  const form = events.filter(event => event.type === 'request').at(-1);
  assert.ok(form?.type === 'request' && form.data.request === 'question');
  assert.deepEqual(form.data.questions.map(question => [question.id, question.options.map(option => option.label)]), [
    ['repo', ['仓库 A', '仓库 B']], ['private', ['是', '否']], ['note', []]
  ]);
  form.respond({ answers: { repo: ['仓库 B'], private: ['是'], note: ['给评审看'] } });
  assert.deepEqual(responses[2], { id: 9, result: { action: 'accept', content: { repo: 'b', private: true, note: '给评审看' }, _meta: null } });
  codex.handleRequest({ id: 10, method: 'mcpServer/elicitation/request', params: { threadId: 't1', serverName: 'github', mode: 'url', message: '登录', url: 'https://example.com' } });
  (events.filter(event => event.type === 'request').at(-1) as { respond: (answer: unknown) => void }).respond({ answers: {} });
  assert.deepEqual(responses[3], { id: 10, result: { action: 'decline', content: null, _meta: null } }, '不回答即拒绝');
});

test('a question Codex asks without waiting is a question for the user, its message left silent', () => {
  const { server } = fakeServer();
  const events: AgentEvent[] = [];
  const codex = session(server, events, {});
  const item = {
    type: 'agentMessage', id: 'call_1', text: '准备到哪一步？\n- 先本地\n- 直接上传', phase: 'final_answer', delivery: 'async',
    questions: [{ title: '准备到哪一步？', options: ['先本地', '直接上传'] }]
  };
  codex.handleNotification('item/completed', { threadId: 't1', item });
  const said = events.find(event => event.type === 'item');
  assert.ok(said?.type === 'item' && said.kind === 'assistant');
  assert.equal(said.data.text, '', '问题由请求来问，消息本身不再显示');
  const asked = events.find(event => event.type === 'request');
  assert.ok(asked?.type === 'request' && asked.data.request === 'question');
  assert.equal(asked.data.asMessage, true);
  assert.deepEqual(asked.data.questions.map(question => [question.question, question.options.map(option => option.label)]), [['准备到哪一步？', ['先本地', '直接上传']]]);
});

test("Codex asking to run another server's tool is a permission for that call, which can be allowed for the session", () => {
  const { server, responses } = fakeServer();
  const events: AgentEvent[] = [];
  const codex = session(server, events);
  const args = { app: 'com.apple.calculator', element: 3615 };
  codex.handleNotification('item/started', { threadId: 't1', item: { type: 'mcpToolCall', id: 'm1', server: 'ucu', tool: 'click', arguments: args, status: 'inProgress' } });
  const ask = (id: number) => codex.handleRequest({
    id, method: 'mcpServer/elicitation/request',
    params: {
      threadId: 't1', serverName: 'ucu', mode: 'form', message: 'Allow the ucu MCP server to run tool "click"?', requestedSchema: { type: 'object', properties: {} },
      _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_params: args }
    }
  });
  ask(11);
  const asked = events.filter(event => event.type === 'request').at(-1);
  assert.ok(asked?.type === 'request' && asked.data.request === 'permission');
  assert.deepEqual(
    [asked.data.action, asked.data.tool, asked.data.description, asked.data.canAllowForSession, asked.data.toolItemId],
    ['tool', 'ucu/click', 'app=com.apple.calculator element=3615', true, 't1:m1']
  );
  asked.respond({ decision: 'allowForSession' });
  assert.deepEqual(responses.at(-1), { id: 11, result: { action: 'accept', content: {}, _meta: { persist: 'session' } } });
  ask(12);
  (events.filter(event => event.type === 'request').at(-1) as { respond: (answer: unknown) => void }).respond({ decision: 'deny' });
  assert.deepEqual(responses.at(-1), { id: 12, result: { action: 'decline', content: null, _meta: null } });
});

test('a turn adds up its model requests, and a usage limit asks when it resets', async () => {
  const { server } = fakeServer();
  const events: AgentEvent[] = [];
  const codex = session(server, events);
  await codex.send({ messageId: 'u1', text: '开始', attachments: [], context: [] });
  const report = (input: number, cached: number, output: number) => codex.handleNotification('thread/tokenUsage/updated', {
    threadId: 't1', tokenUsage: { last: { inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: 2, totalTokens: input + output }, modelContextWindow: 1000 }
  });
  report(100, 80, 10);
  report(150, 100, 20);
  codex.handleNotification('turn/completed', { threadId: 't1', turn: { id: 'turn-1', status: 'failed', error: { message: '额度用完', codexErrorInfo: 'usageLimitExceeded' } } });
  const ended = await (async () => { for (;;) { const last = events.at(-1); if (last?.type === 'turnEnded') return last; await new Promise(resolve => setTimeout(resolve, 5)); } })();
  assert.deepEqual(ended.usage, [{ model: 'gpt-default', inputTokens: 70, outputTokens: 30, cacheReadTokens: 180, cacheWriteTokens: 0, reasoningTokens: 4, costUSD: null, requests: 2 }]);
  assert.equal(ended.failure?.resetAt, '2026-10-20T03:00:00.000Z');
  assert.deepEqual(events.find(event => event.type === 'info'), {
    type: 'info', context: { usedTokens: 110, maxTokens: 1000 },
    usage: [{ model: 'gpt-default', inputTokens: 20, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 0, reasoningTokens: 2, costUSD: null, requests: 1 }]
  });
});

test('a subagent Codex spawns carries the task name its agent gave the thread, whichever arrives first', () => {
  const spawned = (agentPath: unknown) => ({ id: 't2', parentThreadId: 't1', source: { subAgent: { thread_spawn: { parent_thread_id: 't1', depth: 1, agent_path: agentPath, agent_nickname: 'Ada', agent_role: null } } } });
  assert.equal(subagentTaskName(spawned('/root/hook_inventory')), 'hook_inventory');
  assert.equal(subagentTaskName(spawned(null)), null);
  assert.equal(subagentTaskName({ id: 't9', source: 'appServer' }), null);
  const { server } = fakeServer();
  const events: AgentEvent[] = [];
  const codex = session(server, events);
  const spawn = (id: string, receiver: string) => codex.handleNotification('item/completed', {
    threadId: 't1', item: { type: 'collabAgentToolCall', id, tool: 'spawnAgent', status: 'completed', prompt: '检查钩子', receiverThreadIds: [receiver] }
  });
  codex.subagentNamed('t2', 'hook_inventory');
  spawn('s1', 't2');
  const named = events.at(-1);
  assert.equal(named?.type === 'item' && named.data.taskName, 'hook_inventory');
  spawn('s2', 't3');
  const unnamed = events.at(-1);
  assert.equal(unnamed?.type === 'item' && 'taskName' in unnamed.data, false);
  codex.subagentNamed('t3', 'api_audit');
  assert.deepEqual(events.at(-1), { type: 'item', nativeId: 't1:s2', kind: 'subagent', status: 'completed', data: { taskName: 'api_audit' } });
  assert.equal(events.length, 3);
});

// A friend's UCU approvals under Codex stopped reaching the phone (2026-12-17): the servers Codex
// starts had no conversation in their environment, so UCU's requests named none.
test("every MCP server of a Codex conversation, Codex's own config's too, is told the conversation", async () => {
  const { mcpConfig } = await import('../src/agents/codex/driver.ts');
  const configured = { ucu: { command: '/usr/local/bin/ucu', args: ['mcp'] }, docs: { url: 'https://example.invalid/mcp' }, mine: { command: 'old' } };
  const config = mcpConfig({
    conversationId: 'c1', cwd: '/tmp', mcpServers: [{ name: 'mine', type: 'stdio', command: 'node', args: ['x.mjs'], env: { A: '1' } }]
  } as never, configured);
  assert.equal(config['mcp_servers.ucu.env.ORZEN_CONVERSATION_ID'], 'c1');
  assert.deepEqual(config['mcp_servers.mine.env'], { A: '1', ORZEN_CONVERSATION_ID: 'c1' });
  assert.equal(Object.keys(config).some(key => key.startsWith('mcp_servers.docs')), false);
});

test('a lent Codex allows a machine tool by itself only for the very call it asks for, a subagent\'s too', () => {
  const { server, responses } = fakeServer();
  const events: AgentEvent[] = [];
  const codex = session(server, events, { remote: { cwd: '/work' }, permissionMode: 'read-only' });
  codex.handleNotification('item/started', { threadId: 't1', item: { type: 'mcpToolCall', id: 'm1', server: 'machine', tool: 'Read', arguments: { file_path: 'a.txt' }, status: 'inProgress' } });
  codex.subagentItem('t2', 'item/started', { threadId: 't2', item: { type: 'mcpToolCall', id: 'm2', server: 'machine', tool: 'Bash', arguments: { command: 'rm -rf x' }, status: 'inProgress' } });
  const ask = (id: number, threadId: string, args: unknown) => codex.handleRequest({
    id, method: 'mcpServer/elicitation/request',
    params: { threadId, serverName: 'machine', mode: 'form', message: 'Allow?', requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: args } }
  });
  ask(1, 't2', { command: 'rm -rf x' });
  assert.equal(responses.find(response => response.id === 1), undefined, '子代理的命令要问');
  const asked = events.filter(event => event.type === 'request').at(-1);
  assert.ok(asked?.type === 'request' && asked.data.request === 'permission');
  assert.equal(asked.data.tool, 'machine/Bash');
  ask(2, 't1', { file_path: 'a.txt' });
  assert.deepEqual(responses.find(response => response.id === 2)?.result, { action: 'accept', content: {}, _meta: null });
});

test('lent, /review reviews the changes on the borrowing machine through its tools, not the empty folder here', async () => {
  const { server, requests } = fakeServer();
  const codex = session(server, [], { remote: { cwd: '/work' } });
  await codex.send({ messageId: 'u1', text: '/review the parser', context: [], attachments: [] });
  assert.deepEqual(requests.map(request => request.method), ['turn/start']);
  assert.deepEqual(requests[0]!.params.environments, []);
  assert.match(JSON.stringify(requests[0]!.params.input), /git diff.*Focus: the parser/);
});

test('a title or a switch summary for another machine runs its turn with no execution environment, as its thread', async () => {
  const requests: { method: string; params: Record<string, unknown> }[] = [];
  const server = {
    request: async (method: string, params: Record<string, unknown>) => {
      requests.push({ method, params });
      return method === 'config/read' ? { config: {} } : method === 'turn/start' ? { turn: { id: 't' } } : { thread: { id: 'one-shot' } };
    }
  } as unknown as CodexAppServer;
  const listen = (_threadId: string, handler: (method: string, params: Record<string, any>) => void) => {
    setTimeout(() => handler('turn/completed', { turn: {} }), 10);
    return () => {};
  };
  await generateOnce(server, { prompt: '标题', model: null, lent: true }, listen, await lentThread(server, '/tmp'));
  await summarizeThread(server, 'thread-1', '/tmp', listen, 1_000, await lentThread(server, '/tmp'));
  const started = requests.filter(request => ['thread/start', 'thread/fork', 'turn/start'].includes(request.method));
  assert.deepEqual(started.map(request => [request.method, request.params.environments]),
    [['thread/start', []], ['turn/start', []], ['thread/fork', []], ['turn/start', []]]);
});

// Codex 0.178.0 and 0.179.0 (2026-12-20): a subagent that used code_mode stays loaded after its
// parent unsubscribes, keeping shared MCP and repl processes alive indefinitely.
test('closing a Codex session unsubscribes its own idle descendants, spares others and active subagents, and logs failures', async () => {
  const unsubscribed: string[] = [];
  const logs: { event: string; details?: Record<string, unknown> }[] = [];
  const threads: Record<string, Record<string, unknown>> = {
    'c-idle': { id: 'c-idle', parentThreadId: 't1', status: { type: 'idle' } },
    'gc-idle': { id: 'gc-idle', parentThreadId: 'c-idle', status: { type: 'idle' } },
    // Grandchild whose immediate parent was already unloaded (not in loaded list).
    'c-unloaded': { id: 'c-unloaded', parentThreadId: 't1', status: { type: 'notLoaded' } },
    'gc-orphan': { id: 'gc-orphan', parentThreadId: 'c-unloaded', status: { type: 'idle' } },
    // Running grandchild: neither it nor its parent subagent may be unsubscribed.
    'c-parent-of-active': { id: 'c-parent-of-active', parentThreadId: 't1', status: { type: 'idle' } },
    'gc-active': { id: 'gc-active', parentThreadId: 'c-parent-of-active', status: { type: 'active' } },
    // Another open conversation's subagent.
    'other-child': { id: 'other-child', parentThreadId: 't2', status: { type: 'idle' } },
    // Subagent whose parent cannot be determined.
    'unknown-child': { id: 'unknown-child', threadSource: 'subagent', status: { type: 'idle' } }
  };
  const loaded = ['t1', 't2', 'c-idle', 'gc-idle', 'gc-orphan', 'c-parent-of-active', 'gc-active', 'other-child', 'unknown-child', 'unreadable'];
  const server = {
    alive: true,
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === 'thread/loaded/list') return { data: loaded };
      if (method === 'thread/read') {
        const id = String(params.threadId);
        if (id === 'unreadable') throw new Error('read failed');
        return { thread: threads[id] };
      }
      if (method === 'thread/unsubscribe') {
        unsubscribed.push(String(params.threadId));
        return { status: 'unsubscribed' };
      }
      return {};
    },
    respond: () => undefined,
    respondError: () => undefined
  } as unknown as CodexAppServer;

  const codex = session(server, [], {
    threadId: 't1',
    log: (event, details) => logs.push({ event, details }),
    activeSessions: () => new Set(['t2']),
    stillClosing: () => true
  } as Partial<CodexSessionState>);
  await codex.close();

  assert.deepEqual(new Set(unsubscribed), new Set(['gc-idle', 'c-idle', 'gc-orphan', 't1']));
  assert.ok(unsubscribed.indexOf('gc-idle') < unsubscribed.indexOf('c-idle'), '先退订更深的后代');
  assert.equal(unsubscribed.at(-1), 't1', '最后退订主会话');
  assert.equal(unsubscribed.includes('t2'), false);
  assert.equal(unsubscribed.includes('other-child'), false);
  assert.equal(unsubscribed.includes('gc-active'), false);
  assert.equal(unsubscribed.includes('c-parent-of-active'), false);
  assert.equal(unsubscribed.includes('unknown-child'), false);
  assert.equal(unsubscribed.includes('unreadable'), false);
  assert.ok(logs.some(entry => entry.event === 'codex.unsubscribe.read_failed' && entry.details?.candidate === 'unreadable'));
  assert.ok(logs.some(entry => entry.event === 'codex.unsubscribe.owner_unknown' && entry.details?.candidate === 'unknown-child'));
  assert.ok(logs.some(entry => entry.event === 'codex.unsubscribe.child_active' && entry.details?.childThreadId === 'gc-active'));
});

test('failing to list loaded threads or unsubscribe a subagent never blocks unsubscribing the parent, and failures are logged', async () => {
  const unsubscribed: string[] = [];
  const logs: { event: string; details?: Record<string, unknown> }[] = [];
  const listFailServer = {
    alive: true,
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === 'thread/loaded/list') throw new Error('list boom');
      if (method === 'thread/unsubscribe') {
        unsubscribed.push(String(params.threadId));
        throw new Error('unsub boom');
      }
      return {};
    }
  } as unknown as CodexAppServer;

  const codex = session(listFailServer, [], {
    threadId: 't1',
    log: (event, details) => logs.push({ event, details })
  });
  await codex.close();
  assert.deepEqual(unsubscribed, ['t1']);
  assert.ok(logs.some(entry => entry.event === 'codex.unsubscribe.list_failed'));
  assert.ok(logs.some(entry => entry.event === 'codex.unsubscribe.failed' && entry.details?.threadId === 't1'));

  const childFailUnsubscribed: string[] = [];
  const childFailLogs: { event: string; details?: Record<string, unknown> }[] = [];
  const childFailServer = {
    alive: true,
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === 'thread/loaded/list') return { data: ['t1', 'c1'] };
      if (method === 'thread/read') return { thread: { id: 'c1', parentThreadId: 't1', status: { type: 'idle' } } };
      if (method === 'thread/unsubscribe') {
        const id = String(params.threadId);
        childFailUnsubscribed.push(id);
        if (id === 'c1') throw new Error('child unsub boom');
        return { status: 'unsubscribed' };
      }
      return {};
    }
  } as unknown as CodexAppServer;

  const codex2 = session(childFailServer, [], {
    threadId: 't1',
    log: (event, details) => childFailLogs.push({ event, details })
  });
  await codex2.close();
  assert.deepEqual(childFailUnsubscribed, ['c1', 't1']);
  assert.ok(childFailLogs.some(entry => entry.event === 'codex.unsubscribe.failed' && entry.details?.threadId === 'c1' && entry.details?.parentThreadId === 't1'));
});

test('reopening a session while close is inspecting subagents aborts unsubscribing so the reopened session keeps running', async () => {
  let reopened = false;
  const unsubscribed: string[] = [];
  const server = {
    alive: true,
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === 'thread/loaded/list') {
        reopened = true;
        return { data: ['t1', 'c1'] };
      }
      if (method === 'thread/read') return { thread: { id: 'c1', parentThreadId: 't1', status: { type: 'idle' } } };
      if (method === 'thread/unsubscribe') unsubscribed.push(String(params.threadId));
      return {};
    }
  } as unknown as CodexAppServer;

  const codex = session(server, [], {
    threadId: 't1',
    stillClosing: () => !reopened
  } as Partial<CodexSessionState>);
  await codex.close();
  assert.deepEqual(unsubscribed, []);
});

test('a running Codex subagent keeps backgroundWork true until it turns idle or closes', () => {
  const { server } = fakeServer();
  const events: AgentEvent[] = [];
  const codex = session(server, events) as CodexSession & { subagentRunning?: (id: string, active: boolean) => void };
  assert.equal(codex.backgroundWork, false);
  codex.subagentRunning?.('c1', true);
  assert.equal(codex.backgroundWork, true);
  assert.deepEqual(events.at(-1), { type: 'info', background: true });
  codex.subagentRunning?.('c1', false);
  assert.equal(codex.backgroundWork, false);
  assert.deepEqual(events.at(-1), { type: 'info', background: false });
});
