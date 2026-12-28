import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { openThread } from '../src/core/transitions/threads.ts';
import { chats } from '../src/extensions/chats/index.ts';
import { moves } from '../src/extensions/moves/index.ts';
import { callTool, connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let claude: FakeDriver;
let codex: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  claude = new FakeDriver('claude');
  codex = new FakeDriver('codex');
  codex.renamesOnMove = true;
  host = await testHost(directory.path, [claude, codex], [chats(), moves()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const user = { kind: 'user' as const };
const answered = (driver: FakeDriver) => driver.latest.end();
const project = (name: string) => {
  const path = join(directory.path, name);
  mkdirSync(path, { recursive: true });
  return path;
};

test('deleting a conversation deletes each native session it had once', async () => {
  const started = await host.service.send({ requestId: 'a', from: user, create: { agent: 'claude', kind: 'chat' }, text: '你好' });
  answered(claude);
  await host.service.send({ requestId: 'b', from: user, conversationId: started.conversationId, text: '接着' });
  answered(claude);
  await host.service.update(started.conversationId, { agent: 'codex' });
  await host.service.send({ requestId: 'c', from: user, conversationId: started.conversationId, text: '换一个' });
  answered(codex);
  await host.service.delete(started.conversationId);
  assert.deepEqual(claude.deleted, [claude.sessions[0]!.nativeId], 'Claude Code 的会话只删一次');
  assert.deepEqual(codex.deleted, [codex.sessions[0]!.nativeId]);
});

test('a native session another conversation still has is not deleted with the first, but with the last', async () => {
  const first = await host.service.send({ requestId: 'a', from: user, create: { agent: 'claude', kind: 'chat' }, text: '你好' });
  answered(claude);
  const second = await host.service.send({ requestId: 'b', from: user, create: { agent: 'claude', kind: 'chat' }, text: '另一个' });
  answered(claude);
  const { nativeId } = claude.sessions[0]!;
  host.store.write(tx => openThread(tx, { conversationId: second.conversationId, agent: 'claude', nativeId, model: null }));
  await host.service.delete(first.conversationId);
  assert.equal(claude.deleted.length, 0);
  await host.service.delete(second.conversationId);
  assert.ok(claude.deleted.includes(nativeId));
});

test('a session being deleted cannot be imported meanwhile, which would leave a conversation without its session', async () => {
  const { conversationId } = await host.service.send({ requestId: 'a', from: user, create: { agent: 'claude', kind: 'chat' }, text: '你好' });
  answered(claude);
  const { nativeId } = claude.sessions[0]!;
const cwd = project('导入');
  let found = () => {};
  const looking = new Promise<void>(resolve => { found = resolve; });
  let asked = () => {};
  const began = new Promise<void>(resolve => { asked = resolve; });
  Object.assign(claude, { readSession: async () => ({ nativeId, title: '你好', cwd, createdAt: null, updatedAt: null, model: null, turns: [] }), forSession: async () => { asked(); await looking; return null; } });
  const deleting = host.service.delete(conversationId);
  await began;
  await assert.rejects(host.service.importSession('claude', nativeId, []), /正在删除/);
  found();
  await deleting;
  assert.deepEqual(claude.deleted, [nativeId]);
});

test('an import still under way when the session was imported by another and deleted makes no conversation', async () => {
  const nativeId = 'one';
  const cwd = project('导入');
  const waits: (() => void)[] = [];
  Object.assign(claude, { readSession: () => new Promise(resolve => waits.push(() => resolve({ nativeId, title: '你好', cwd, createdAt: null, updatedAt: null, model: null, turns: [] }))) });
  const slow = assert.rejects(host.service.importSession('claude', nativeId, []), /已经删除/);
  const quick = host.service.importSession('claude', nativeId, []);
  await waitFor(() => waits.length === 2);
  waits[1]!();
  await host.service.delete((await quick).id);
  assert.deepEqual(claude.deleted, [nativeId]);
  waits[0]!();
  await slow;
  // One brought back afterwards, by the agent itself, can be.
  const again = host.service.importSession('claude', nativeId, []);
  await waitFor(() => waits.length === 3);
  waits[2]!();
  assert.ok((await again).id);
});

test('a moved chat works in the project with its native sessions there; its folder goes when empty, else into the project', async () => {
  const target = project('B');
  const empty = await host.service.send({ requestId: 'a', from: user, create: { agent: 'claude', kind: 'chat' }, text: '做个 demo' });
  answered(claude);
  await host.service.update(empty.conversationId, { agent: 'codex' });
  await host.service.send({ requestId: 'b', from: user, conversationId: empty.conversationId, text: '接着' });
  answered(codex);
  const chatFolder = host.store.conversation(empty.conversationId)!.cwd;
  const moved = await host.service.move(empty.conversationId, target);
  assert.equal(moved.conversation.cwd, target);
  assert.equal(moved.conversation.kind, 'project');
  await waitFor(() => !existsSync(chatFolder));
  assert.deepEqual(claude.moves.map(move => move.to), [target]);
  const threads = host.store.conversationThreads(empty.conversationId);
  assert.deepEqual(threads.map(thread => thread.nativeId), [claude.sessions[0]!.nativeId, codex.sessions[0]!.nativeId, `${codex.sessions[0]!.nativeId}@moved`],
    'Codex 接着用新的副本，旧的留在记录里');
  await host.service.delete(empty.conversationId);
  assert.deepEqual(codex.deleted, [`${codex.sessions[0]!.nativeId}@moved`, codex.sessions[0]!.nativeId], '先删副本，再删它读的旧线程');

  const kept = await host.service.send({ requestId: 'c', from: user, create: { agent: 'claude', kind: 'chat' }, text: '另一个' });
  answered(claude);
  const folder = host.store.conversation(kept.conversationId)!.cwd;
  writeFileSync(join(folder, 'demo.html'), '<p>demo</p>');
  await host.service.move(kept.conversationId, target);
  await waitFor(() => existsSync(join(target, 'OrZen Chats', basename(folder), 'demo.html')));
  assert.equal(existsSync(folder), false);
});

// 2026-12-19: a session that could not go along (its records refused to move, as the folder had a
// copy of it already) left the conversation in the new folder, where it went on without it.
test('a conversation whose session cannot be moved stays where it was, with the sessions moved before it moved back', async () => {
  const target = project('B');
  const started = await host.service.send({ requestId: 'a', from: user, create: { agent: 'claude', kind: 'project', cwd: project('A') }, text: '你好' });
  answered(claude);
  await host.service.update(started.conversationId, { agent: 'codex' });
  await host.service.send({ requestId: 'b', from: user, conversationId: started.conversationId, text: '接着' });
  answered(codex);
  const before = host.store.conversation(started.conversationId)!.cwd;
  codex.moveSession = async () => { throw new Error('要移去的文件夹里已经有这个会话'); };
  await assert.rejects(host.service.move(started.conversationId, target), /已经有这个会话/);
  assert.equal(host.store.conversation(started.conversationId)!.cwd, before);
  assert.deepEqual(claude.moves.map(move => move.to), [target, before]);
});

test('a chat\'s agent is told how to use the folder of its own, and a project\'s is not', async () => {
  await host.service.send({ requestId: 'a', from: user, create: { agent: 'claude', kind: 'chat' }, text: '你好' });
  assert.match(claude.latest.options.instructions ?? '', /chat without a project/);
  await host.service.send({ requestId: 'b', from: user, create: { agent: 'codex', kind: 'project', cwd: project('P') }, text: '你好' });
  assert.doesNotMatch(codex.latest.options.instructions ?? '', /chat without a project/);
});

test('deleting a project deletes the conversations started in it, archived ones too, and leaves its folder', async () => {
  const folder = project('A');
  const other = project('C');
  const first = await host.service.send({ requestId: 'a', from: user, create: { agent: 'claude', kind: 'project', cwd: folder }, text: '一' });
  answered(claude);
  const second = await host.service.send({ requestId: 'b', from: user, create: { agent: 'codex', kind: 'project', cwd: folder }, text: '二' });
  answered(codex);
  await host.service.update(second.conversationId, { archived: true });
  const elsewhere = await host.service.send({ requestId: 'c', from: user, create: { agent: 'claude', kind: 'project', cwd: other }, text: '三' });
  answered(claude);
  assert.deepEqual(await host.service.deleteProject(folder), { deleted: 2 });
  assert.equal(host.store.conversation(first.conversationId), null);
  assert.equal(host.store.conversation(second.conversationId), null);
  assert.ok(host.store.conversation(elsewhere.conversationId));
  assert.equal(existsSync(folder), true, '文件夹留着');
  assert.equal(claude.deleted.length + codex.deleted.length, 2);
});

test('a chat\'s agent moves the chat to a project when its turn ends, and goes on there', async () => {
  const sent = await host.service.send({ requestId: 'a', from: user, create: { agent: 'claude', kind: 'chat' }, text: '聊聊这个想法' });
  const agent = claude.latest;
  const chatFolder = host.store.conversation(sent.conversationId)!.cwd;
  const target = join(project('Documents'), '新项目');
  const call = (args: Record<string, unknown>) => callTool(agent, 'move_to_project', args);
  assert.equal((await call({ folder: '../外面', next: '开干' })).isError, true);
  assert.equal((await call({ folder: target, next: ' ' })).isError, true);
  assert.equal((await call({ folder: join(dirname(chatFolder), '里面'), next: '开干' })).isError, true);
  assert.equal((await call({ folder: target, next: '开始写第一版' })).isError, false);
  assert.equal((await call({ folder: join(target, '另一个'), next: '开干' })).isError, true, '只移一次');
  assert.equal(existsSync(target), true);
  assert.equal(host.store.conversation(sent.conversationId)!.kind, 'chat', '这一轮结束前不移动');

  answered(claude);
  await waitFor(() => claude.latest !== agent && claude.latest.sent.length === 1);
  const moved = host.store.conversation(sent.conversationId)!;
  assert.deepEqual([moved.kind, moved.cwd], ['project', target]);
  const next = claude.latest;
  assert.notEqual(next, agent);
  assert.equal(next.options.cwd, target);
  assert.match(next.sent[0]?.text ?? '', /已移到项目[\s\S]*开始写第一版/);
  await waitFor(() => !existsSync(chatFolder));

  writeFileSync(join(target, 'plan.md'), '计划');
  assert.equal((await callTool(next, 'move_to_project', { folder: target, next: '开干' })).isError, true, '已经在这个文件夹');
  const other = join(directory.path, 'Documents', '另一个项目');
  assert.equal((await callTool(next, 'move_to_project', { folder: other, next: '接着做' })).isError, false);
  next.end();
  await waitFor(() => claude.latest !== next && claude.latest.sent.length === 1);
  assert.equal(host.store.conversation(sent.conversationId)!.cwd, other);
  assert.match(claude.latest.sent[0]?.text ?? '', /已从项目 新项目 移到项目[\s\S]*接着做/);
  assert.equal(existsSync(join(target, 'plan.md')), true, '原项目的文件不动');
});

test('a chat goes to a folder the agent made first, and one stopped stays a chat, with only a folder made for it gone', async () => {
  const existing = project('已有');
  const first = await host.service.send({ requestId: 'a', from: user, create: { agent: 'claude', kind: 'chat' }, text: '聊聊' });
  await callTool(claude.latest, 'move_to_project', { folder: existing, next: '开干' });
  await host.service.interrupt(first.conversationId, user);
  await waitFor(() => host.store.conversation(first.conversationId)!.status === 'idle');
  assert.equal(host.store.conversation(first.conversationId)!.kind, 'chat');
  assert.equal(existsSync(existing), true, '不是为它建的文件夹留着');

  await host.service.send({ requestId: 'b', from: user, conversationId: first.conversationId, text: '再来' });
  const made = join(project('Documents'), '不要了');
  await callTool(claude.latest, 'move_to_project', { folder: made, next: '开干' });
  await host.service.interrupt(first.conversationId, user);
  await waitFor(() => !existsSync(made));

  await host.service.send({ requestId: 'c', from: user, conversationId: first.conversationId, text: '还是移吧' });
  await callTool(claude.latest, 'move_to_project', { folder: existing, next: '开干' });
  answered(claude);
  await waitFor(() => host.store.conversation(first.conversationId)!.cwd === existing);
});

test('a conversation is deleted with its children for every device, archived ones page, and reading syncs', async () => {
  const client = await connect(host.port);
  await client.call('sync', { since: 0 });
  const parent = await host.service.send({ requestId: 'p', from: user, create: { agent: 'claude', kind: 'chat' }, text: '上层' });
  claude.latest.end();
  const child = await host.service.send({ requestId: 'c', from: user, create: { agent: 'claude', kind: 'chat', parentId: parent.conversationId }, text: '子对话' });
  await assert.rejects(client.call('conversation.delete', { id: parent.conversationId }), { code: 'busy' });
  claude.latest.end();
  const before = host.store.seq;
  await client.call('conversation.delete', { id: parent.conversationId });
  assert.equal(host.store.conversation(child.conversationId), null);
  const changed = host.store.conversations({ since: before });
  assert.deepEqual(changed.map(entry => Boolean(entry.deletedAt)), [true, true], '其他设备同步到删除标记');
  assert.equal(host.store.conversationTurns(parent.conversationId).length, 0);
  assert.ok(!host.store.conversations().some(entry => entry.id === parent.conversationId));

  const kept = await host.service.send({ requestId: 'k', from: user, create: { agent: 'claude', kind: 'chat' }, text: '留着' });
  claude.latest.end();
  await client.call('conversation.update', { id: kept.conversationId, archived: true });
  const archived = await client.call('conversation.archived', { limit: 10 });
  assert.deepEqual(archived.conversations.map((entry: { id: string }) => entry.id), [kept.conversationId]);
  assert.equal(archived.tag, undefined, '没有要标记的旧客户端，回答照旧');
  const tagged = await client.call('conversation.archived', { limit: 10, known: '' });
  assert.deepEqual(tagged.conversations, archived.conversations);
  assert.deepEqual(await client.call('conversation.archived', { limit: 10, known: tagged.tag }), { tag: tagged.tag, unchanged: true });
  await client.call('conversation.update', { id: kept.conversationId, title: '改过名' });
  const renamed = await client.call('conversation.archived', { limit: 10, known: tagged.tag });
  assert.deepEqual([renamed.conversations[0].title, renamed.tag !== tagged.tag], ['改过名', true], '变了就重新给全部');
  const read = await client.call('conversation.update', { id: kept.conversationId, read: true });
  assert.equal(read.readAt, read.activityAt);
  const unread = await client.call('conversation.update', { id: kept.conversationId, read: false });
  assert.equal(unread.readAt, null, '标为未读，以后再看');
});
