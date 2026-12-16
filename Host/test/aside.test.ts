import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { AgentSession, AgentStatus, BranchInput, BranchResult, OpenSessionOptions } from '../src/contracts/agents.ts';
import { aside } from '../src/extensions/aside/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

/// An agent whose branching, opening and status can be held up, as a slow one's are.
class SlowDriver extends FakeDriver {
  readonly askingMode = 'asking';
  /// Each waits for this.
  hold: Promise<unknown> | null = null;
  failure: Error | null = null;

  override async branch(input: BranchInput): Promise<BranchResult> {
    await this.hold;
    return super.branch(input);
  }

  override async open(options: OpenSessionOptions, listener: Parameters<FakeDriver['open']>[1]): Promise<AgentSession> {
    await this.hold;
    if (this.failure) throw this.failure;
    return super.open(options, listener);
  }

  override async status(): Promise<AgentStatus> {
    await this.hold;
    return super.status();
  }
}

let directory: ReturnType<typeof temporaryDirectory>;
let driver: SlowDriver;
let host: Host;
let client: Awaited<ReturnType<typeof connect>>;

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = new SlowDriver();
  host = await testHost(directory.path, [driver, new FakeDriver('other')], [aside()]);
  client = await connect(host.port);
});

afterEach(async () => {
  client.socket.close();
  await host.close();
  directory.remove();
});

/// A conversation with one finished turn.
async function conversation(permissionMode = 'default') {
  const sent = await host.service.send({
    requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: directory.path, permissionMode }, text: '记住 ALPHA'
  });
  driver.latest.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '记住了' } });
  driver.latest.end();
  return sent;
}

/// A side question its agent has been given.
async function ask(conversationId: string, params: Record<string, unknown> = {}) {
  const sessions = driver.sessions.length;
  const asked = await client.call('aside.ask', { conversationId, text: '旁边问一句', ...params });
  await waitFor(() => driver.sessions.length > sessions && driver.latest.sent.length);
  return { id: asked.conversationId as string, turnId: asked.turnId as string, session: driver.latest };
}

const modeOf = (id: string) => host.store.conversation(id)!.permissionMode;

test('a side question forks the conversation into a child, or starts one empty without its context', async () => {
  const sent = await conversation('bypass');
  const source = sent.conversationId;
  const native = driver.latest.nativeId;
  const asked = await ask(source, { text: '我让你记住了什么？' });
  const side = host.store.conversation(asked.id)!;
  assert.equal(side.parentId, source, '是原对话的子对话，列表里不显示');
  assert.deepEqual(side.origin, { kind: 'extension', name: 'aside', role: 'aside' });
  assert.equal(asked.session.options.permissionMode, 'bypass', '权限和原对话一样');
  assert.deepEqual(side.forkedFrom, { conversationId: source, turnId: sent.turnId });
  assert.deepEqual(host.store.conversationTurns(side.id).map(turn => turn.input.text), ['记住 ALPHA', '我让你记住了什么？']);
  assert.deepEqual(driver.branches, [{ from: native, keep: 1 }]);
  assert.equal(asked.session.options.nativeId, `${native}~1`, '在分支出的原生会话上回答');
  assert.equal(host.store.conversationTurns(side.id)[0]!.threadId, host.store.latestThread(side.id, 'fake')!.id, '带过来的一轮算这个会话看过的');
  asked.session.end();

  const empty = await ask(source, { text: '另一个问题', context: false });
  const fresh = host.store.conversation(empty.id)!;
  assert.equal(fresh.parentId, source);
  assert.equal(fresh.forkedFrom, null);
  assert.equal(fresh.cwd, directory.path);
  assert.equal(empty.session.options.permissionMode, 'bypass');
  assert.deepEqual(host.store.conversationTurns(fresh.id).map(turn => turn.input.text), ['另一个问题']);
  empty.session.end();

  assert.equal(host.store.conversationTurns(source).length, 1, '原对话不变');
  await assert.rejects(client.call('aside.ask', { conversationId: source, text: '  ' }), /没有问题/);
});

test('a side question is there with its turn running before its agent is, and one that cannot start is that turn failing', async () => {
  const { conversationId } = await conversation();
  for (const context of [true, false]) {
    let go = () => {};
    driver.hold = new Promise<void>(resolve => { go = resolve; });
    const asked = await client.call('aside.ask', { conversationId, text: '慢的也先显示', context });
    assert.equal(host.store.turn(asked.turnId)!.status, 'running');
    assert.equal(host.store.item(host.store.turn(asked.turnId)!.userItemId!)!.data.text, '慢的也先显示');
    driver.failure = new Error('打不开');
    go();
    const failed = await waitFor(() => host.store.turn(asked.turnId)!.status === 'failed' && host.store.turn(asked.turnId));
    assert.equal((failed as { failure: { message: string } }).failure.message, '打不开');
    driver.hold = driver.failure = null;
  }
});

test('stopped while its session is being branched, a side question is not sent, and the next one goes on from the conversation', async () => {
  const { conversationId } = await conversation();
  let go = () => {};
  driver.hold = new Promise<void>(resolve => { go = resolve; });
  const asked = await client.call('aside.ask', { conversationId, text: '停掉的一句' });
  await client.call('turn.interrupt', { conversationId: asked.conversationId });
  await waitFor(() => host.store.turn(asked.turnId)!.status === 'interrupted');
  go();
  driver.hold = null;
  await waitFor(() => driver.branches.length);
  const before = driver.sessions.length;
  await client.call('message.send', { requestId: crypto.randomUUID(), conversationId: asked.conversationId, text: '再问一句' });
  await waitFor(() => driver.sessions.length === before + 1 && driver.latest.sent.length === 1);
  assert.match(driver.latest.options.nativeId ?? '', /~1$/);
  assert.equal(driver.latest.sent.length, 1);
});

test('a side question is in the conversation\'s permission mode as it changes, each turn starting in it, until it is given one of its own', async () => {
  const { conversationId } = await conversation('bypass');
  const main = driver.latest;
  const side = await ask(conversationId);
  const nested = await ask(side.id, { context: false });
  const own = await ask(conversationId);
  const planned = await ask(conversationId, { context: false });
  // Chosen on it, even the mode it already has, or with a plan's approval.
  await client.call('conversation.update', { id: own.id, permissionMode: 'bypass' });
  planned.session.emit({ type: 'request', nativeId: 'plan', data: { request: 'plan', plan: '计划' } as never, respond: () => undefined });
  await client.call('request.respond', { itemId: host.store.pendingRequests(planned.id)[0]!.id, answer: { decision: 'allow', permissionMode: 'edits' } });
  side.session.end();
  const set = (permissionMode: string) => client.call('conversation.update', { id: conversationId, permissionMode });
  await set('ask');
  assert.deepEqual([side, nested, own, planned].map(({ id }) => modeOf(id)), ['ask', 'ask', 'bypass', 'edits']);

  // A session that does not take the mode is not sent the message in the one it had.
  const again = async (id: string) => client.call('message.send', { requestId: crypto.randomUUID(), conversationId: id, text: '追问' }) as Promise<{ turnId: string }>;
  const { session } = side;
  const before = driver.sessions.length;
  await again(side.id);
  await waitFor(() => driver.sessions.length === before + 1 && driver.latest.sent.length === 1);
  const opened = driver.latest;
  assert.equal(driver.sessions.length, before + 1, '空闲的会话不能当场换就重新打开');
  assert.equal(session.closed, true);
  assert.equal(opened.options.permissionMode, 'ask');
  // Nor one whose turn ran on as it changed.
  nested.session.update = async () => { throw new Error('换不了'); };
  nested.session.end();
  for (let i = 0; i < 2; i++) {
    const retried = await again(nested.id);
    const failed = await waitFor(() => {
      const turn = host.store.turn(retried.turnId);
      return turn?.status === 'failed' ? turn : null;
    });
    assert.match(failed.failure?.message ?? '', /换不了/);
  }
  assert.equal(nested.session.sent.length, 1);

  // The agent changing its own mode changes the conversation's too, and a side question at work hears of it at once.
  const told: unknown[] = [];
  Object.assign(opened, { permissionNow: (mode: unknown) => told.push(mode) });
  main.emit({ type: 'info', permissionMode: 'edits' });
  assert.equal(modeOf(side.id), 'edits');
  assert.deepEqual(told, ['edits']);
  opened.end();
  const updatesBefore = driver.latest.updates.length;
  await again(side.id);
  await waitFor(() => driver.latest.updates.length > updatesBefore);
  assert.deepEqual(driver.latest.updates.at(-1) ?? driver.latest.options.permissionMode, { permissionMode: 'edits' });
});

test('a conversation on another agent leaves its side questions in the mode that asks, and back, in its own again', async () => {
  const { conversationId } = await conversation('bypass');
  const side = await ask(conversationId);
  const told: unknown[] = [];
  Object.assign(side.session, { permissionNow: (mode: unknown) => told.push(mode) });
  // Even when the new agent uses the same permissionMode name, a running side question is tightened at once.
  await client.call('conversation.update', { id: conversationId, agent: 'other', permissionMode: 'bypass' });
  assert.equal(modeOf(side.id), 'asking');
  assert.deepEqual(told, ['asking']);
  await client.call('conversation.update', { id: conversationId, agent: 'fake', permissionMode: 'bypass' });
  assert.equal(modeOf(side.id), 'bypass');
  assert.deepEqual(told, ['asking', 'bypass']);
});

test('a side question asked before they followed the conversation (2026-12-14) stays in its mode', async () => {
  const { conversationId } = await conversation('bypass');
  const side = await ask(conversationId);
  const { followsPermission: _, ...before } = host.store.conversation(side.id)!;
  host.store.write(tx => tx.putConversation({ ...before, permissionMode: 'plan' }));
  await client.call('conversation.update', { id: conversationId, permissionMode: 'ask' });
  assert.equal(modeOf(side.id), 'plan');
});

test('a message whose agent is starting as the conversation is given another one goes to the first', async () => {
  const { conversationId } = await conversation('bypass');
  await client.call('conversation.update', { id: conversationId, archived: true });
  let go = () => {};
  driver.hold = new Promise<void>(resolve => { go = resolve; });
  const sent = client.call('message.send', { requestId: crypto.randomUUID(), conversationId, text: '启动中换了 Agent' });
  await waitFor(() => host.store.conversationTurns(conversationId).length === 2);
  await client.call('conversation.update', { id: conversationId, agent: 'other', permissionMode: 'other-full' });
  go();
  await sent;
  await waitFor(() => driver.latest.sent.length > 0);
  assert.equal(driver.latest.sent[0]!.text, '启动中换了 Agent');
  assert.deepEqual(driver.latest.updates, []);
  assert.equal(host.store.conversationTurns(conversationId)[1]!.agent, 'fake');
});
