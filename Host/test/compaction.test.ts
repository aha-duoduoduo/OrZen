import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { compactionOptions } from '../src/agents/compaction.ts';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { antigravityFlavor } from '../src/agents/acp/antigravity.ts';
import { COMPACT_AT_OPTION, COORDINATOR_COMPACT_OPTION } from '../src/contracts/agents.ts';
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
  Object.assign(driver, { options: compactionOptions() });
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
  const roleSession = driver.latest;
  assert.equal(roleSession.options.compactAt, 250_000);
  assert.equal(driver.sessions.at(-2)!.closed, true);
  // The ring is measured against it.
  roleSession.emit({ type: 'info', context: { usedTokens: 100_000, maxTokens: 1_000_000 } });
  roleSession.end();
  await ended(next.turnId);
  assert.deepEqual(host.store.conversation(role.conversationId)!.context, { usedTokens: 100_000, maxTokens: 250_000 });

  // Regular compaction point configured: applies to plain chats, project members and subagents,
  // while the coordinator keeps its own point and its open session.
  const phone = await connect(host.port);
  await phone.call('agents.configure', { agent: 'fake', values: { compactAt: '400000' } });
  const plainNext = await send('再来一句', plain.conversationId);
  assert.equal(driver.latest.options.compactAt, 400_000);
  driver.latest.emit({ type: 'info', context: { usedTokens: 120_000, maxTokens: 1_000_000 } });
  driver.latest.end();
  await ended(plainNext.turnId);
  assert.deepEqual(host.store.conversation(plain.conversationId)!.context, { usedTokens: 120_000, maxTokens: 400_000 });

  const memberNext = await send('继续', member.conversationId);
  assert.equal(driver.latest.options.compactAt, 400_000);
  driver.latest.end();
  await ended(memberNext.turnId);

  const child = await host.service.send({
    requestId: crypto.randomUUID(), from: { kind: 'user' }, text: '子任务',
    create: { agent: 'fake', kind: 'chat', parentId: role.conversationId }
  });
  assert.equal(driver.latest.options.compactAt, 400_000, '子代理按普通对话压缩点');
  driver.latest.end();
  await ended(child.turnId);

  const coordStill = await send('协调照旧', role.conversationId);
  assert.equal(roleSession.closed, false, '协调对话压缩点未变，沿用原会话');
  assert.equal(roleSession.options.compactAt, 250_000, '协调对话保持 25 万');
  assert.equal(roleSession.sent.at(-1)?.text, '协调照旧');
  roleSession.end();
  await ended(coordStill.turnId);

  // Coordinator's option changed independently; 0 means the agent's own setting.
  await phone.call('agents.configure', { agent: 'fake', values: { coordinatorCompactAt: '300000' } });
  const again = await send('再来', role.conversationId);
  assert.equal(driver.latest.options.compactAt, 300_000);
  driver.latest.end();
  await ended(again.turnId);

  await phone.call('agents.configure', { agent: 'fake', values: { coordinatorCompactAt: '0' } });
  const coordOwn = await send('不提前', role.conversationId);
  assert.equal(driver.latest.options.compactAt, undefined);
  driver.latest.end();
  await ended(coordOwn.turnId);

  // Set for the conversation; 0 overrides the agent's regular option, null goes back to it.
  await phone.call('conversation.update', { id: plain.conversationId, compactAt: 150_000 });
  const set = await send('第三件', plain.conversationId);
  assert.equal(driver.latest.options.compactAt, 150_000);
  driver.latest.end();
  await ended(set.turnId);
  await phone.call('conversation.update', { id: plain.conversationId, compactAt: 0 });
  const own = await send('第四件', plain.conversationId);
  assert.equal(driver.latest.options.compactAt, undefined);
  driver.latest.end();
  await ended(own.turnId);
  await phone.call('conversation.update', { id: plain.conversationId, compactAt: null });
  const back = await send('第五件', plain.conversationId);
  assert.equal(driver.latest.options.compactAt, 400_000);
  driver.latest.end();
  await ended(back.turnId);
  await assert.rejects(phone.call('conversation.update', { id: role.conversationId, compactAt: 1_000 }), { code: 'invalid' });

  // Resetting regular compaction to 0 returns to the agent's own setting.
  await phone.call('agents.configure', { agent: 'fake', values: { compactAt: '0' } });
  const reset = await send('第六件', plain.conversationId);
  assert.equal(driver.latest.options.compactAt, undefined);
  driver.latest.end();
  await ended(reset.turnId);
  phone.socket.close();
});

test('only agents that support compaction points declare the two options', () => {
  const environment = async () => ({});
  const log = () => undefined;
  const optionKeys = (options?: { key: string }[]) => (options ?? []).map(option => option.key);
  const claude = new ClaudeDriver({ executablePath: null, dataDirectory: directory.path, environment, log });
  const remote = new RemoteDriver({ runner: 'other', environment, log });
  const codex = new CodexDriver({ executablePath: null, environment, hostVersion: '0.0.0', log });
  const pi = new PiDriver({ executablePath: null, environment, log });
  const agy = new AcpDriver({ id: 'antigravity', name: 'Antigravity', command: 'agy', args: ['acp'], env: {}, flavor: antigravityFlavor }, { environment, hostVersion: '0.0.0', log });

  for (const supported of [claude, remote, codex]) {
    assert.equal(supported.capabilities.compactAt, true, supported.id);
    assert.ok(optionKeys(supported.options).includes(COMPACT_AT_OPTION), `${supported.id} 有普通对话压缩点`);
    assert.ok(optionKeys(supported.options).includes(COORDINATOR_COMPACT_OPTION), `${supported.id} 有协调者压缩点`);
  }
  for (const unsupported of [pi, agy]) {
    assert.ok(!unsupported.capabilities.compactAt, unsupported.id);
    assert.ok(!optionKeys(unsupported.options).includes(COMPACT_AT_OPTION), `${unsupported.id} 不显示普通对话压缩点`);
    assert.ok(!optionKeys(unsupported.options).includes(COORDINATOR_COMPACT_OPTION), `${unsupported.id} 不显示协调者压缩点`);
  }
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
