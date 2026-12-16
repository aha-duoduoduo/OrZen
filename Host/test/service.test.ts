import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { SendParams } from '../src/core/service.ts';
import { titles } from '../src/extensions/titles/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let driver: FakeDriver;
let host: Host;

const user = { kind: 'user', client: 'iPhone' } as const;

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = new FakeDriver();
  host = await testHost(directory.path, [driver, new FakeDriver('other')], [titles()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

function send(params: Partial<SendParams> & { text: string }) {
  return host.service.send({ requestId: crypto.randomUUID(), from: user, ...params });
}

const startChat = (text = '第一条') => send({ create: { agent: 'fake', kind: 'chat' }, text });

test('the first message creates the conversation and runs it in a new native session', async () => {
  const sent = await startChat('帮我看看这个项目');
  assert.equal(sent.delivery, 'started');
  const conversation = host.store.conversation(sent.conversationId)!;
  assert.equal(conversation.title, '帮我看看这个项目');
  assert.equal(conversation.titleSource, 'auto');
  assert.equal(conversation.status, 'running');
  const session = driver.latest;
  assert.equal(session.options.nativeId, null);
  const [message] = host.store.recentItems(sent.conversationId, 10);
  assert.equal(message?.kind, 'user');
  assert.deepEqual(message?.data.from, user);
  assert.equal(session.sent[0]?.messageId, message?.id);
  const turn = host.store.turn(sent.turnId)!;
  assert.equal(turn.agent, 'fake');
  assert.equal(turn.hostVersion, host.info.version);
  assert.ok(turn.threadId);
  assert.equal(host.store.thread(turn.threadId)?.nativeId, session.nativeId);
});

test('a client’s new conversation is answered once its message is in, while its agent starts', async () => {
  let opened!: () => void;
  const opening = new Promise<void>(resolve => { opened = resolve; });
  const open = driver.open.bind(driver);
  driver.open = async (options, listener) => { await opening; return open(options, listener); };
  const sent = await send({ create: { agent: 'fake', kind: 'chat' }, text: '马上显示', answerWhenRecorded: true });
  assert.equal(driver.sessions.length, 0);
  const [message] = host.store.recentItems(sent.conversationId, 10);
  assert.equal(message?.data.text, '马上显示');
  assert.equal(host.store.turn(sent.turnId)?.status, 'running');
  opened();
  await waitFor(() => driver.sessions[0]?.sent.length === 1);

  // A start that fails after the answer is the turn's failure, in an existing conversation too.
  driver.open = async () => { throw new Error('起不来'); };
  const failing = await send({ create: { agent: 'fake', kind: 'chat' }, text: '再来一个', answerWhenRecorded: true });
  const turn = await waitFor(() => { const ended = host.store.turn(failing.turnId); return ended?.status === 'failed' && ended; });
  assert.equal(turn.failure?.message, '起不来');

  driver.latest.end();
  driver.latest.send = async () => { throw new Error('发不出去'); };
  const existingFail = await send({ conversationId: sent.conversationId, text: '这次起不来', answerWhenRecorded: true });
  assert.equal(existingFail.delivery, 'started');
  const failedTurn = await waitFor(() => { const ended = host.store.turn(existingFail.turnId); return ended?.status === 'failed' && ended; });
  assert.equal(failedTurn.failure?.message, '发不出去');
});

test('what the agent reports becomes items, and the turn records how it ended', async () => {
  const sent = await startChat();
  const session = driver.latest;
  session.emit({ type: 'info', version: '9.9.9' });
  session.emit({ type: 'item', nativeId: 'tool-1', kind: 'command', status: 'running', data: { tool: 'Bash', input: {}, command: 'ls' } });
  session.emit({ type: 'delta', nativeId: 'answer-1', kind: 'assistant', text: '正在' });
  session.emit({ type: 'item', nativeId: 'answer-1', kind: 'assistant', status: 'completed', data: { text: '处理完成' } });
  session.emit({ type: 'state', state: { totals: 3 } });
  session.end('completed', {
    usage: [{ model: 'small', inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 0, reasoningTokens: null, costUSD: 0.01, requests: 2 }],
    nativeTurnId: 'native-turn-1'
  });
  const items = host.store.recentItems(sent.conversationId, 10);
  assert.deepEqual(items.map(item => [item.kind, item.status]), [['user', 'completed'], ['command', 'completed'], ['assistant', 'completed']]);
  assert.ok(items.every(item => item.completedAt));
  const conversation = host.store.conversation(sent.conversationId)!;
  assert.equal(conversation.status, 'idle');
  assert.equal(conversation.preview, '处理完成');
  const turn = host.store.turn(sent.turnId)!;
  assert.equal(turn.status, 'completed');
  assert.equal(turn.nativeTurnId, 'native-turn-1');
  assert.equal(turn.usage?.[0]?.requests, 2);
  assert.equal(turn.agentVersion, '9.9.9');
  assert.ok(turn.firstOutputAt);
  const thread = host.store.thread(turn.threadId!)!;
  assert.deepEqual(thread.state, { totals: 3 });
  assert.equal(thread.seenPosition, items.at(-1)?.position);
});

test('messages sent while a turn runs either join it or wait in order', async () => {
  const sent = await startChat();
  const session = driver.latest;
  const steered = await send({ conversationId: sent.conversationId, text: '顺便看看测试', delivery: 'auto' });
  assert.equal(steered.delivery, 'steered');
  assert.equal(session.steered[0]?.text, '顺便看看测试');
  const first = await send({ conversationId: sent.conversationId, text: '排队一', delivery: 'queue' });
  await send({ conversationId: sent.conversationId, text: '排队二', delivery: 'queue' });
  assert.equal(first.delivery, 'queued');
  session.end();
  await waitFor(() => session.sent.length === 2);
  assert.equal(session.sent[1]?.text, '排队一');
  const started = host.store.item(host.store.turn(first.turnId)!.userItemId!)!;
  assert.equal(started.data.delivery, 'queued');
  session.end();
  await waitFor(() => session.sent.length === 3);
  assert.equal(session.sent[2]?.text, '排队二');
});

test('a stopped turn records who stopped it and holds the queue until resumed', async () => {
  const sent = await startChat();
  await send({ conversationId: sent.conversationId, text: '排队', delivery: 'queue' });
  await host.service.interrupt(sent.conversationId, user);
  const turn = host.store.turn(sent.turnId)!;
  assert.equal(turn.status, 'interrupted');
  assert.deepEqual(turn.stoppedBy, user);
  assert.equal(host.store.conversation(sent.conversationId)?.queueHeld, true);
  assert.equal(driver.latest.sent.length, 1);
  await host.service.resumeQueue(sent.conversationId);
  await waitFor(() => driver.latest.sent.length === 2);
});

test('taking back the last message of a held queue lets it go', async () => {
  const sent = await startChat();
  const first = await send({ conversationId: sent.conversationId, text: '排队一', delivery: 'queue' });
  const second = await send({ conversationId: sent.conversationId, text: '排队二', delivery: 'queue' });
  await host.service.interrupt(sent.conversationId, user);
  assert.equal(host.store.conversation(sent.conversationId)?.queueHeld, true);
  await host.service.removeQueued(first.turnId);
  assert.equal(host.store.conversation(sent.conversationId)?.queueHeld, true);
  await host.service.removeQueued(second.turnId);
  assert.equal(host.store.conversation(sent.conversationId)?.queueHeld, false);
});

test('a request waits for its answer, which goes back to the agent and stays on the item', async () => {
  const sent = await startChat();
  const session = driver.latest;
  session.emit({ type: 'item', nativeId: 'tool-9', kind: 'command', status: 'running', data: { tool: 'Bash', input: {} } });
  let answered: unknown = null;
  session.emit({
    type: 'request', nativeId: 'r1', respond: answer => { answered = answer; },
    data: { request: 'permission', action: 'command', tool: 'Bash', input: {}, canAllowForSession: true, toolItemId: 'tool-9' }
  });
  const [request] = host.store.pendingRequests(sent.conversationId);
  assert.equal(host.store.conversation(sent.conversationId)?.status, 'waiting');
  assert.equal(request?.data.toolItemId, host.store.itemByNativeId(sent.conversationId, 'tool-9')?.id);
  host.service.respond(request!.id, { decision: 'allow' }, user);
  assert.deepEqual(answered, { decision: 'allow' });
  const resolved = host.store.item(request!.id)!;
  assert.equal(resolved.status, 'answered');
  assert.deepEqual(resolved.data.answeredBy, user);
  assert.equal(host.store.conversation(sent.conversationId)?.status, 'running');
});

test('a mode the agent switches to by itself shows on the conversation', async () => {
  const sent = await startChat();
  driver.latest.emit({ type: 'info', permissionMode: 'plan' });
  assert.equal(host.store.conversation(sent.conversationId)?.permissionMode, 'plan');
});

test('a long first line is cut with an ellipsis for the title', async () => {
  const sent = await startChat('长'.repeat(80) + '\n第二行');
  const title = host.store.conversation(sent.conversationId)!.title;
  assert.equal([...title].length, 60);
  assert.ok(title.endsWith('…'));
  // No mark left hanging before the ellipsis.
  const cut = await startChat('长'.repeat(58) + '，后面还有很多字很多字');
  assert.equal(host.store.conversation(cut.conversationId)!.title, '长'.repeat(58) + '…');
});

test('a model titles a new conversation in the background, and replaces a title someone set only when asked to', async () => {
  driver.generate = async input => {
    assert.match(input.prompt, /修复登录后的重定向/);
    assert.equal(input.model, 'small');
    return '标题：“登录重定向修复”。';
  };
  const client = await connect(host.port);
  await client.call('extensions.configure', { name: 'titles', values: { generators: { fake: { agent: 'fake', model: 'small' } } } });
  const sent = await host.service.send({ requestId: 't', from: user, create: { agent: 'fake', kind: 'chat' }, text: '帮我修复登录后的重定向循环' });
  await waitFor(() => host.store.conversation(sent.conversationId)?.titleSource === 'generated');
  assert.equal(host.store.conversation(sent.conversationId)?.title, '登录重定向修复');
  driver.latest.end();
  await host.service.update(sent.conversationId, { title: '我自己起的' });
  assert.equal(host.service.setGeneratedTitle(sent.conversationId, '不该替换'), false);
  assert.deepEqual(await client.call('titles.regenerate', { conversationId: sent.conversationId }), { title: '登录重定向修复' });
  assert.equal(host.store.conversation(sent.conversationId)?.titleSource, 'generated');
});

test('the time a turn stood waiting for an answer is not counted as work', async () => {
  const sent = await startChat();
  const session = driver.latest;
  session.emit({
    type: 'request', nativeId: 'r1', respond: () => {},
    data: { request: 'permission', action: 'command', tool: 'Bash', input: {}, canAllowForSession: false }
  });
  const [request] = host.store.pendingRequests(sent.conversationId);
  await new Promise(resolve => setTimeout(resolve, 150));
  host.service.respond(request!.id, { decision: 'allow' }, user);
  session.end('completed');
  const turn = host.store.turn(sent.turnId)!;
  const wall = Date.parse(turn.completedAt!) - Date.parse(turn.startedAt!);
  assert.ok(wall >= 150, `wall ${wall}`);
  assert.ok(turn.durationMs! <= wall - 140, `worked ${turn.durationMs} of ${wall}`);
});

test('a failed turn notes its failure and holds the queue when the agent hit a usage limit', async () => {
  const sent = await startChat();
  await send({ conversationId: sent.conversationId, text: '排队', delivery: 'queue' });
  driver.latest.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: '2099-01-01T00:00:00.000Z' } });
  const turn = host.store.turn(sent.turnId)!;
  assert.equal(turn.failure?.class, 'usage_limit');
  const error = host.store.recentItems(sent.conversationId, 10).find(item => item.kind === 'error');
  assert.equal(error?.data.resetAt, '2099-01-01T00:00:00.000Z');
  assert.equal(host.store.conversation(sent.conversationId)?.queueHeld, true);
});

test('switching agents keeps the conversation and opens the other agent its own native session', async () => {
  const sent = await startChat();
  driver.latest.end();
  await assert.rejects(host.service.update(sent.conversationId, { agent: 'missing' }), /没有 missing/);
  await host.service.update(sent.conversationId, { agent: 'other' });
  assert.equal(driver.latest.closed, true);
  const second = await send({ conversationId: sent.conversationId, text: '换个 Agent' });
  const turn = host.store.turn(second.turnId)!;
  assert.equal(turn.agent, 'other');
  const thread = host.store.thread(turn.threadId!)!;
  assert.equal(thread.agent, 'other');
  assert.notEqual(thread.id, host.store.turn(sent.turnId)!.threadId);
  assert.equal(host.store.latestThread(sent.conversationId, 'fake')?.nativeId, driver.latest.nativeId);
});

// A setting that needs a new session, changed while a turn ran, closed the session after the
// queued turn had started on it, and that turn failed.
test('a setting that needs a new session, changed while a turn runs, is in place before the queued turn starts', async () => {
  const sent = await startChat();
  const first = driver.latest;
  first.update = async settings => {
    first.updates.push(settings);
    if (first.updates.length === 1) await new Promise(resolve => setTimeout(resolve, 100));
    return 'restart';
  };
  await host.service.update(sent.conversationId, { permissionMode: 'default' });
  const queued = await send({ conversationId: sent.conversationId, text: '排队的一轮', delivery: 'queue' });
  assert.equal(queued.delivery, 'queued');
  first.end();
  const given = await waitFor(() => driver.sessions.find(session => session.sent.some(input => input.text === '排队的一轮')));
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.notEqual(given, first);
  assert.equal(given.closed, false);
  assert.equal(given.options.permissionMode, 'default');
});

test('settings and another agent chosen while a turn runs are for the next turn', async () => {
  const sent = await startChat();
  const first = driver.latest;
  await host.service.update(sent.conversationId, { effort: 'high' });
  assert.deepEqual(first.updates, []);
  first.end();
  await waitFor(() => first.updates.length > 0);
  assert.deepEqual(first.updates, [{ effort: 'high' }]);
  const running = await send({ conversationId: sent.conversationId, text: '再来一轮' });
  await host.service.update(sent.conversationId, { agent: 'other', model: 'other-model' });
  // The running turn goes on with its agent; the next opens the other one.
  assert.equal(first.closed, false);
  assert.deepEqual(first.updates, [{ effort: 'high' }]);
  first.end();
  await waitFor(() => host.store.turn(running.turnId)?.status === 'completed');
  const next = await send({ conversationId: sent.conversationId, text: '换个 Agent' });
  assert.equal(host.store.turn(next.turnId)!.agent, 'other');
  assert.equal(first.closed, true);
});

test('a question the agent asked without waiting outlives its turn, and its answer goes as the next message', async () => {
  const sent = await startChat();
  const ask = (id: string) => driver.latest.emit({
    type: 'request', nativeId: id, respond: () => assert.fail('不经过 Agent 回答'),
    data: { request: 'question', questions: [{ id: 'q1', header: '', question: '先做哪个？', options: [{ label: '本地', description: '' }, { label: '上传', description: '' }], multiSelect: false }], asMessage: true }
  });
  ask('ask-1');
  driver.latest.end();
  const [question] = host.store.pendingRequests(sent.conversationId);
  assert.ok(question, '这一轮结束后提问还在');
  assert.equal(host.store.conversation(sent.conversationId)?.status, 'waiting');
  host.service.respond(question.id, { answers: { q1: ['本地'] } }, user);
  await waitFor(() => driver.latest.sent.at(-1)?.text === '本地');
  assert.equal(host.store.item(question.id)?.status, 'answered');
  assert.equal(host.store.conversation(sent.conversationId)?.status, 'running');

  ask('ask-2');
  driver.latest.end();
  await send({ conversationId: sent.conversationId, text: '都先放着' });
  assert.deepEqual(host.store.pendingRequests(sent.conversationId), [], '直接回复也算回答了');

  ask('ask-3');
  driver.latest.end();
  const [third] = host.store.pendingRequests(sent.conversationId);
  host.service.respond(third!.id, { decision: 'deny', message: '换成上传' }, user);
  await waitFor(() => driver.latest.sent.at(-1)?.text === '换成上传');
  assert.deepEqual(host.store.item(third!.id)?.data.answer, { answers: { q1: ['换成上传'] } }, '卡片下面写的回复是回答，不是拒绝');
});

test('work the agent goes on with in the background outlives the turn, and ends with the agent', async () => {
  const sent = await startChat();
  const session = driver.latest;
  const item = (nativeId: string) => host.store.recentItems(sent.conversationId, 20).find(entry => entry.nativeId === nativeId);
  session.emit({ type: 'item', nativeId: 'agent-1', kind: 'subagent', status: 'running', data: { description: '调查' } });
  session.emit({ type: 'item', nativeId: 'step-1', parentNativeId: 'agent-1', kind: 'command', status: 'running', data: { command: 'ls' } });
  session.emit({ type: 'item', nativeId: 'agent-1', kind: 'subagent', status: 'running', data: { background: true } });
  session.emit({ type: 'item', nativeId: 'tool-1', kind: 'command', status: 'running', data: { command: 'pwd' } });
  session.end('completed');
  assert.deepEqual(['agent-1', 'step-1', 'tool-1'].map(id => item(id)?.status), ['running', 'running', 'completed']);
  // Its steps after the turn are still its own, and its report finishes it.
  session.emit({ type: 'item', nativeId: 'step-2', parentNativeId: 'agent-1', kind: 'command', status: 'running', data: { command: 'cat' } });
  assert.equal(item('step-2')?.turnId, sent.turnId);
  session.emit({ type: 'item', nativeId: 'agent-1', kind: 'subagent', status: 'completed', data: { output: '查完了' } });
  session.emit({ type: 'ended', error: null });
  assert.deepEqual(['agent-1', 'step-1', 'step-2'].map(id => item(id)?.status), ['completed', 'interrupted', 'interrupted']);
  // An agent that stops with no word, as when the Host itself stops, leaves its work to the restart.
  await send({ conversationId: sent.conversationId, text: '再查一次' });
  driver.latest.emit({ type: 'item', nativeId: 'agent-2', kind: 'subagent', status: 'running', data: { background: true } });
  driver.latest.end('completed');
  await host.close();
  host = await testHost(directory.path, [driver]);
  assert.equal(item('agent-2')?.status, 'interrupted');
});

test('a restart ends the turn that was running and expires its requests', async () => {
  const sent = await startChat();
  driver.latest.emit({
    type: 'request', nativeId: 'r1', respond: () => undefined,
    data: { request: 'question', questions: [] }
  });
  await host.close();
  host = await testHost(directory.path, [driver]);
  const turn = host.store.turn(sent.turnId)!;
  assert.equal(turn.status, 'failed', '没有人让它停，记为没有完成');
  assert.equal(turn.failure?.class, 'host_restart');
  assert.equal(host.store.recentItems(sent.conversationId, 10).find(item => item.kind === 'request')?.status, 'expired');
  assert.equal(host.store.conversation(sent.conversationId)?.status, 'idle');
  await send({ conversationId: sent.conversationId, text: '继续' });
  assert.equal(driver.latest.options.nativeId, driver.sessions[0]?.nativeId);
});

test('the same request ID sent twice runs once', async () => {
  const requestId = crypto.randomUUID();
  const first = await host.service.send({ requestId, from: user, create: { agent: 'fake', kind: 'chat' }, text: '只发一次' });
  const again = await host.service.send({ requestId, from: user, create: { agent: 'fake', kind: 'chat' }, text: '只发一次' });
  assert.deepEqual(again, first);
  assert.equal(host.store.conversations().length, 1);
});

test('conversations nest seven levels deep at most, whichever extension starts them', async () => {
  let parentId = (await startChat()).conversationId;
  for (let level = 1; level <= 7; level += 1) {
    parentId = (await host.service.send({
      requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat', parentId }, text: `第 ${level} 层`
    })).conversationId;
  }
  await assert.rejects(host.service.send({
    requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat', parentId }, text: '第 8 层'
  }), /子代理最多 7 层/);
});

test('work an agent left in the background ends with its session, and the conversation no longer goes on with it', async () => {
  const sent = await startChat();
  driver.latest.backgroundWork = true;
  driver.latest.end();
  await waitFor(() => host.store.conversation(sent.conversationId)?.continues === 'background');
  driver.latest.emit({ type: 'ended', error: null });
  assert.equal(host.store.conversation(sent.conversationId)?.continues, null);
});

test('a native session that cannot go on is replaced within the turn, once', async () => {
  const sent = await host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '第一条' });
  driver.latest.end();
  await waitFor(() => host.store.turn(sent.turnId)?.status === 'completed');
  const first = driver.latest;
  const next = await host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, conversationId: sent.conversationId, text: '第二条' });
  await waitFor(() => first.sent.length === 2);
  const failure = { class: 'session' as const, message: '模型读不了这段历史' };
  first.end('failed', { failure });
  await waitFor(() => driver.latest !== first && driver.latest.sent.length === 1);
  assert.equal(driver.latest.options.nativeId, null, '新开的会话不续接旧的');
  assert.equal(driver.latest.sent[0]!.text, '第二条');
  assert.equal(host.store.turn(next.turnId)?.status, 'running', '同一轮接着运行');
  assert.ok(host.store.conversationItems(sent.conversationId).some(item => item.kind === 'notice' && /重新开始/.test(String(item.data.text))));
  assert.equal(host.store.conversationItems(sent.conversationId).filter(item => item.kind === 'user').length, 2, '消息不重复');

  // A new session that also fails ends the turn, rather than going round.
  const second = driver.latest;
  second.end('failed', { failure });
  await waitFor(() => host.store.turn(next.turnId)?.status === 'failed');
  assert.equal(driver.latest, second);
  assert.equal(host.store.turn(next.turnId)?.failure?.class, 'session');
});

test('a message its agent refuses to take while it runs is taken back out of the transcript', async () => {
  const sent = await host.service.send({ requestId: 'r', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '开始' });
  const session = driver.latest;
  session.steer = async () => { throw new Error('现在不能插话'); };
  await assert.rejects(host.service.send({ requestId: 's', from: { kind: 'user' }, conversationId: sent.conversationId, text: '插一句', delivery: 'steer' }), /现在不能插话/);
  assert.equal(host.store.recentItems(sent.conversationId, 20).some(item => item.kind === 'user' && item.data.text === '插一句'), false);
  session.end();
});

test('the same request sent twice at once makes one conversation', async () => {
  const params: SendParams = { requestId: 'twice', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '只要一个' };
  const [first, second] = await Promise.all([host.service.send(params), host.service.send(params)]);
  assert.equal(first.conversationId, second.conversationId);
  assert.equal(host.store.conversations().filter(entry => entry.title.includes('只要一个') || entry.preview.includes('只要一个')).length, 1);
  assert.equal(driver.sessions.length, 1);
  driver.latest.end();
});

test('a queued turn that could not start lets the one after it start', async () => {
  const sent = await host.service.send({ requestId: 'a', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '第一' });
  const session = driver.latest;
  const queue = (text: string) => host.service.send({ requestId: text, from: { kind: 'user' }, conversationId: sent.conversationId, text, delivery: 'queue' });
  await queue('第二');
  await queue('第三');
  const send = session.send.bind(session);
  session.send = async input => {
    if (input.text === '第二') throw new Error('发不出去');
    return send(input);
  };
  session.end();
  await waitFor(() => driver.sessions.flatMap(entry => entry.sent).some(input => input.text === '第三'));
  assert.equal(host.store.conversationTurns(sent.conversationId).find(turn => turn.input.text === '第二')?.status, 'failed');
  driver.latest.end();
});

test('stopped while its session opens again, the turn ends stopped and its message does not go', async () => {
  const sent = await host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '开始' });
  const first = driver.latest;
  let release = () => {};
  const opening = new Promise<void>(resolve => { release = resolve; });
  const open = driver.open.bind(driver);
  driver.open = async (options, listener) => {
    await opening;
    return open(options, listener);
  };
  first.end('failed', { failure: { class: 'session', message: '读不了历史' } });
  await waitFor(() => host.store.conversationItems(sent.conversationId).some(item => item.kind === 'notice'));
  await host.service.interrupt(sent.conversationId, { kind: 'user' });
  release();
  await waitFor(() => host.store.turn(sent.turnId)?.status === 'interrupted');
  assert.equal(driver.latest === first ? 0 : driver.latest.sent.length, 0);
});

/// 2026-12-12 review: the change showed as made, and the message went to a session still open to everything.
test('a permission taken back while the session opens holds for the message it opens for', async () => {
  for (const answer of ['applied', 'restart'] as const) {
    const opened = driver.sessions.length;
    const open = driver.open.bind(driver);
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    driver.open = async (options, listener) => {
      driver.open = open;
      await held;
      const session = await open(options, listener);
      const update = session.update.bind(session);
      session.update = async (settings: Parameters<typeof update>[0]) => { await update(settings); return answer; };
      return session;
    };
    const client = await connect(host.port);
    const sent = await client.call('message.send', { requestId: crypto.randomUUID(), create: { agent: 'fake', permissionMode: 'bypassPermissions' }, text: '做事' });
    await client.call('conversation.update', { id: sent.conversationId, permissionMode: 'default' });
    release();
    const given = await waitFor(() => driver.sessions.slice(opened).find(session => session.sent.length));
    assert.equal(given.updates.at(-1)?.permissionMode ?? given.options.permissionMode, 'default', answer);
    given.end();
    client.socket.close();
  }
});
