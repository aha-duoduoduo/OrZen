import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { RequestAnswer } from '../src/contracts/records.ts';
import type { SendParams } from '../src/core/service.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let driver: FakeDriver;
let host: Host;

const user = { kind: 'user', client: 'iPhone' } as const;

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = new FakeDriver();
  host = await testHost(directory.path, [driver, new FakeDriver('other')]);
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

test('a request refuses an answer it does not offer and goes on waiting', async () => {
  const sent = await startChat();
  const session = driver.latest;
  const answers: unknown[] = [];
  const respond = (answer: unknown) => { answers.push(answer); };
  const pending = () => host.store.pendingRequests(sent.conversationId)[0]!;
  const refused = (answer: RequestAnswer) => assert.throws(() => host.service.respond(pending().id, answer, user), /没有这个选项/);

  session.emit({ type: 'request', nativeId: 'question', respond, data: { request: 'question', questions: [] } });
  refused({ decision: 'allow' });
  refused({ decision: 'allowForSession' });
  assert.equal(pending().status, 'pending');
  host.service.respond(pending().id, { decision: 'deny', message: '先不做' }, user);

  session.emit({ type: 'request', nativeId: 'plan', respond, data: { request: 'plan', plan: '第一步' } });
  refused({ decision: 'allowForSession' });
  refused({ answers: {} });
  host.service.respond(pending().id, { decision: 'allow', permissionMode: 'edits' }, user);

  session.emit({ type: 'request', nativeId: 'command', respond, data: { request: 'permission', action: 'command', tool: 'Bash', input: {}, canAllowForSession: false } });
  refused({ decision: 'allowForSession' });
  refused({ decision: 'allow', permissionMode: 'edits' });
  refused({ choice: 'allow' });
  host.service.respond(pending().id, { decision: 'allow' }, user);
  assert.deepEqual(answers, [{ decision: 'deny', message: '先不做' }, { decision: 'allow', permissionMode: 'edits' }, { decision: 'allow' }]);
});

test('switching agents keeps the conversation and opens the other agent its own native session', async () => {
  const sent = await startChat();
  driver.latest.end();
  await assert.rejects(host.service.update(sent.conversationId, { agent: 'missing' }), /没有 missing/);
  await host.service.update(sent.conversationId, { agent: 'other' });
  assert.equal(driver.latest.closed, true);
  await assert.rejects(host.service.update(sent.conversationId, { forAgent: 'fake', permissionMode: 'open' }), /已换了 Agent/);
  assert.notEqual(host.store.conversation(sent.conversationId)?.permissionMode, 'open');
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

test('the same request sent twice at once makes one conversation', async () => {
  const params: SendParams = { requestId: 'twice', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '只要一个' };
  const [first, second] = await Promise.all([host.service.send(params), host.service.send(params)]);
  assert.equal(first.conversationId, second.conversationId);
  assert.equal(host.store.conversations().filter(entry => entry.title.includes('只要一个') || entry.preview.includes('只要一个')).length, 1);
  assert.equal(driver.sessions.length, 1);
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
