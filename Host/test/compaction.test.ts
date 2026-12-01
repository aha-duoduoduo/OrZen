import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { coordinatorCompactionOption } from '../src/agents/compaction.ts';
import type { Extension, HostApi } from '../src/contracts/extensions.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

// Where conversations compact (a project's coordinator lower, docs/compaction.md), and a compaction the
// Host asks for, queued as a turn of its own.

let directory: ReturnType<typeof temporaryDirectory>;
let driver: FakeDriver;
let host: Host;
let api: HostApi;

/// Gives the Host's interface as an extension sees it, and adds words ahead of each message.
const probe: Extension = {
  name: 'probe',
  setup(given) {
    api = given;
    given.hooks.turnStart(() => ({ text: '之前的事' }));
  }
};

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = new FakeDriver();
  Object.assign(driver.capabilities, { compactAt: true });
  Object.assign(driver, { options: [coordinatorCompactionOption()] });
  host = await testHost(directory.path, [driver], [probe, relay()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const send = (text: string, conversationId?: string, delivery?: 'queue') => host.service.send({
  requestId: crypto.randomUUID(), from: { kind: 'user' }, text, ...(delivery ? { delivery } : {}),
  ...(conversationId ? { conversationId } : { create: { agent: 'fake', kind: 'chat' } })
});
const ended = (turnId: string) => waitFor(() => {
  const turn = host.store.turn(turnId);
  return turn && turn.status !== 'running' && turn.status !== 'queued' && turn;
});
/// Makes the conversation a project's role, or its coordinator, as the relay extension does.
const makeRole = (conversationId: string, coordinator = false) => host.store.write(tx => {
  const conversation = host.store.conversation(conversationId)!;
  tx.putConversation({ ...conversation, ext: { ...conversation.ext, relay: { role: '某个角色', ...(coordinator ? { coordinator: true } : {}) } } });
});

test('a coordinator compacts where the agent\'s option says, a conversation of its own where it is set, any other where the agent\'s settings put it', async () => {
  const plain = await send('你好');
  assert.equal(driver.latest.options.compactAt, undefined);
  driver.latest.end();
  await ended(plain.turnId);

  // A member works on: where the agent's settings put it.
  const member = await send('你好');
  makeRole(member.conversationId);
  driver.latest.end();
  await ended(member.turnId);
  const work = await send('接着做', member.conversationId);
  assert.equal(driver.latest.options.compactAt, undefined);
  driver.latest.end();
  await ended(work.turnId);

  const role = await send('你好');
  makeRole(role.conversationId, true);
  driver.latest.end();
  await ended(role.turnId);
  // Made the coordinator after its session opened: the next turn opens one that compacts earlier.
  const next = await send('接着做', role.conversationId);
  assert.equal(driver.latest.options.compactAt, 250_000);
  assert.equal(driver.sessions.at(-2)!.closed, true);
  // The ring is measured against it.
  driver.latest.emit({ type: 'info', context: { usedTokens: 100_000, maxTokens: 1_000_000 } });
  driver.latest.end();
  await ended(next.turnId);
  assert.deepEqual(host.store.conversation(role.conversationId)!.context, { usedTokens: 100_000, maxTokens: 250_000 });

  // The option changed: the next turn takes it.
  const phone = await connect(host.port);
  await phone.call('agents.configure', { agent: 'fake', values: { coordinatorCompactAt: '400000' } });
  const again = await send('再来', role.conversationId);
  assert.equal(driver.latest.options.compactAt, 400_000);
  driver.latest.end();
  await ended(again.turnId);

  // Set for the conversation; 0 is where the agent's own settings put it.
  await phone.call('conversation.update', { id: role.conversationId, compactAt: 150_000 });
  const set = await send('第三件', role.conversationId);
  assert.equal(driver.latest.options.compactAt, 150_000);
  driver.latest.end();
  await ended(set.turnId);
  await phone.call('conversation.update', { id: role.conversationId, compactAt: 0 });
  await send('第四件', role.conversationId);
  assert.equal(driver.latest.options.compactAt, undefined);
  await assert.rejects(phone.call('conversation.update', { id: role.conversationId, compactAt: 1_000 }), { code: 'invalid' });
});

test('an agent that cannot be told where to compact is not', async () => {
  Object.assign(driver.capabilities, { compactAt: false });
  const role = await send('你好');
  makeRole(role.conversationId, true);
  driver.latest.end();
  await ended(role.turnId);
  await send('接着做', role.conversationId);
  assert.equal(driver.latest.options.compactAt, undefined);
});

test('a compaction the Host asks for waits for the turn running, goes before what is sent after it, and goes alone', async () => {
  const first = await send('你好');
  // Nothing to compact before a turn has run in the session.
  await assert.rejects(api.compact(first.conversationId), { code: 'unsupported' });
  driver.latest.end();
  await ended(first.turnId);

  const running = await send('做一件长的事', first.conversationId);
  const compaction = await api.compact(first.conversationId, { instructions: '保留角色职责和没做完的事', asAgent: first.conversationId });
  const after = await send('新的问题', first.conversationId, 'queue');
  // Asked after it, sent as the coordinator sends: queued, not into the running turn.
  assert.equal(compaction.delivery, 'queued');
  const session = driver.latest;
  assert.deepEqual(session.sent.map(input => input.text), ['你好', '做一件长的事']);
  session.end();
  await ended(running.turnId);
  await waitFor(() => session.sent.length === 3);
  assert.equal(session.sent[2]!.text, '/compact 保留角色职责和没做完的事');
  assert.deepEqual(session.sent[2]!.context, [], 'nothing goes ahead of the command');
  assert.deepEqual(host.store.item(host.store.turn(compaction.turnId)!.userItemId!)!.data.from, { kind: 'agent', conversationId: first.conversationId });
  // A compaction that fails still lets what waits behind it run.
  session.end('failed');
  assert.equal((await ended(compaction.turnId)).status, 'failed');
  await waitFor(() => session.sent.length === 4);
  assert.equal(session.sent[3]!.text, '新的问题');
  assert.ok(session.sent[3]!.context.length > 0);
  session.end();
  await ended(after.turnId);
});
