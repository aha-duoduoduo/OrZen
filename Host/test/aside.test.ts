import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { AgentSession, AgentStatus, BranchInput, BranchResult, OpenSessionOptions } from '../src/contracts/agents.ts';
import { aside } from '../src/extensions/aside/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

class SlowDriver extends FakeDriver {
  readonly askingMode = 'asking';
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

async function conversation(permissionMode = 'default') {
  const sent = await host.service.send({
    requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: directory.path, permissionMode }, text: '记住 ALPHA'
  });
  driver.latest.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '记住了' } });
  driver.latest.end();
  return sent;
}

async function ask(conversationId: string, params: Record<string, unknown> = {}) {
  const sessions = driver.sessions.length;
  const asked = await client.call('aside.ask', { conversationId, text: '旁边问一句', ...params });
  await waitFor(() => driver.sessions.length > sessions && driver.latest.sent.length);
  return { id: asked.conversationId as string, turnId: asked.turnId as string, session: driver.latest };
}

const modeOf = (id: string) => host.store.conversation(id)!.permissionMode;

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
  await client.call('conversation.update', { id: own.id, permissionMode: 'bypass' });
  planned.session.emit({ type: 'request', nativeId: 'plan', data: { request: 'plan', plan: '计划' } as never, respond: () => undefined });
  await client.call('request.respond', { itemId: host.store.pendingRequests(planned.id)[0]!.id, answer: { decision: 'allow', permissionMode: 'edits' } });
  side.session.end();
  const set = (permissionMode: string) => client.call('conversation.update', { id: conversationId, permissionMode });
  await set('ask');
  assert.deepEqual([side, nested, own, planned].map(({ id }) => modeOf(id)), ['ask', 'ask', 'bypass', 'edits']);

  const again = async (id: string) => client.call('message.send', { requestId: crypto.randomUUID(), conversationId: id, text: '追问' }) as Promise<{ turnId: string }>;
  const { session } = side;
  const before = driver.sessions.length;
  await again(side.id);
  await waitFor(() => driver.sessions.length === before + 1 && driver.latest.sent.length === 1);
  const opened = driver.latest;
  assert.equal(driver.sessions.length, before + 1, '空闲的会话不能当场换就重新打开');
  assert.equal(session.closed, true);
  assert.equal(opened.options.permissionMode, 'ask');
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
