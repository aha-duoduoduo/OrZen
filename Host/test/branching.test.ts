import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let claude: FakeDriver;
let codex: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  claude = new FakeDriver('claude');
  codex = new FakeDriver('codex');
  host = await testHost(directory.path, [claude, codex], [handoff()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const user = { kind: 'user' as const };
const send = (conversationId: string, text: string) => host.service.send({ requestId: crypto.randomUUID(), from: user, conversationId, text });
/// The agent answers and ends its turn.
const answer = (driver: FakeDriver, text: string) => {
  driver.latest.emit({ type: 'item', nativeId: `${driver.id}-${text}`, kind: 'assistant', status: 'completed', data: { text } });
  driver.latest.end();
};

test('going back before a turn sets it and later ones aside, and each agent continues from a branch of its own session', async () => {
  const first = await host.service.send({ requestId: 'r1', from: user, create: { agent: 'claude', kind: 'chat' }, text: '记住 ALPHA' });
  const id = first.conversationId;
  answer(claude, '记住了 ALPHA');
  const second = await send(id, '记住 BETA');
  answer(claude, '记住了 BETA');
  await host.service.update(id, { agent: 'codex' });
  const third = await send(id, '你那边看看');
  answer(codex, 'Codex 看过了');
  await host.service.update(id, { agent: 'claude' });
  await send(id, '回到 Claude');
  answer(claude, 'Claude 回来了');
  const claudeSession = claude.sessions[0]!.nativeId;

  const rewound = await host.service.rewind(id, third.turnId, user);
  assert.equal(rewound.reverted.length, 2, 'Codex 那一轮与之后 Claude 那一轮都回退');
  assert.deepEqual(claude.branches, [{ from: claudeSession, keep: 2 }], 'Claude 的会话截在它保留的最后一轮之后');
  assert.deepEqual(codex.branches, [], 'Codex 没有保留的轮次，下次新开会话');
  assert.equal(host.store.conversation(id)?.preview, '记住了 BETA');

  const next = await send(id, '你记得什么');
  assert.equal(claude.latest.options.nativeId, `${claudeSession}~2`, '接着在分支上做');
  assert.deepEqual(claude.latest.sent.at(-1)?.context, [], '分支已经包含保留的内容，被回退的不交接');
  answer(claude, 'ALPHA 和 BETA');

  // Editing a message: go back before it and send the new text in its place.
  const edited = await host.service.rewind(id, next.turnId, user, { text: '改成问 ALPHA' });
  assert.equal(edited.sent?.delivery, 'started');
  await waitFor(() => claude.latest.sent.at(-1)?.text === '改成问 ALPHA');
  claude.latest.end();

  await host.service.update(id, { agent: 'codex' });
  await send(id, 'Codex 接手');
  const context = codex.latest.sent.at(-1)!.context.join('\n');
  assert.match(context, /ALPHA/);
  assert.doesNotMatch(context, /Codex 看过了|Claude 回来了/, '交接不包括被回退的轮次');
  assert.equal(codex.latest.options.nativeId, null, 'Codex 新开会话');
  codex.latest.end();

  const fork = await host.service.fork(id, second.turnId, '只到 BETA');
  const turns = host.store.conversationTurns(fork.id);
  assert.deepEqual(turns.map(turn => turn.input.text), ['记住 ALPHA', '记住 BETA']);
  assert.deepEqual(fork.forkedFrom, { conversationId: id, turnId: second.turnId });
  assert.equal(host.store.latestThreads(fork.id).find(thread => thread.agent === 'claude')?.nativeId, `${claudeSession}~2`);
  assert.equal(host.store.conversationTurns(id).length, 7, '原对话不变');
});

test('an edited message is answered once its turn is recorded, not once the agent has opened its session', async () => {
  const first = await host.service.send({ requestId: 'r1', from: user, create: { agent: 'claude', kind: 'chat' }, text: '测试文字一' });
  answer(claude, '收到一');
  const second = await send(first.conversationId, '测试文字二');
  answer(claude, '收到二');
  let opened = () => {};
  const opening = new Promise<void>(resolve => { opened = resolve; });
  const open = claude.open.bind(claude);
  claude.open = async (options, listener) => { await opening; return open(options, listener); };

  const answered = host.service.rewind(first.conversationId, second.turnId, user, { text: '测试文字三' });
  const early = await Promise.race([answered.then(() => true), new Promise<boolean>(resolve => setTimeout(resolve, 500, false))]);
  opened();
  assert.ok(early, 'Agent 还没打开会话，编辑后重来已经回答');
  const edited = await answered;
  assert.equal(host.store.turn(edited.sent!.turnId)?.status, 'running');
  await waitFor(() => claude.latest.sent.at(-1)?.text === '测试文字三');
});

test('rewind preview includes finished history beyond the client window and excludes already reverted turns', async () => {
  const first = await host.service.send({ requestId: 'preview', from: user, create: { agent: 'claude', kind: 'chat' }, text: 'first' });
  answer(claude, 'first answer');
  for (let index = 0; index < 24; index++) {
    await send(first.conversationId, `question ${index}`);
    answer(claude, `answer ${index}`);
  }
  const client = await connect(host.port);
  try {
    const before = host.store.seq;
    const preview = await client.call('conversation.rewindPreview', { id: first.conversationId, turnId: first.turnId });
    assert.equal(preview.turns.length, 25);
    assert.equal(preview.turns[0].text, 'first');
    assert.equal(host.store.seq, before, 'preview never changes history');
    await host.service.rewind(first.conversationId, preview.turns.at(-1).id, user);
    assert.equal((await client.call('conversation.rewindPreview', { id: first.conversationId, turnId: first.turnId })).turns.length, 24);
    await assert.rejects(client.call('conversation.rewindPreview', { id: 'another-conversation', turnId: first.turnId }), { code: 'not_found' });
  } finally { client.socket.close(); }
});

test('a fork keeps its own sessions and settings: going back in it branches its session, never the original\'s', async () => {
  const first = await host.service.send({ requestId: 'f1', from: user, create: { agent: 'claude', kind: 'chat', fast: true }, text: '一' });
  const id = first.conversationId;
  answer(claude, '一的回答');
  const second = await send(id, '二');
  answer(claude, '二的回答');
  await send(id, '三');
  answer(claude, '三的回答');
  const original = claude.sessions[0]!.nativeId;

  const fork = await host.service.fork(id, second.turnId);
  assert.equal(fork.fast, true, '快速档随分支');
  const own = host.store.latestThreads(fork.id).find(thread => thread.agent === 'claude')!;
  assert.deepEqual(host.store.conversationTurns(fork.id).map(turn => turn.threadId), [own.id, own.id]);
  const later = await send(fork.id, '分支里的三');
  answer(claude, '分支的回答');
  await host.service.rewind(fork.id, later.turnId, user);
  assert.deepEqual(claude.branches.at(-1), { from: `${original}~2`, keep: 2 }, '截的是分支自己的会话');

  // Forking a conversation in a git worktree keeps its project (the repository root).
  const repo = join(directory.path, 'repo');
  const tree = join(directory.path, 'tree');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init'], { cwd: repo });
  execFileSync('git', ['worktree', 'add', '-q', tree, '-b', 'wt'], { cwd: repo });
  const inTree = await host.service.send({ requestId: 'wt1', from: user, create: { agent: 'claude', kind: 'project', cwd: tree }, text: '在工作树里' });
  answer(claude, '好');
  const source = host.store.conversation(inTree.conversationId)!;
  assert.equal(source.project, realpathSync(repo));
  const forked = await host.service.fork(source.id, inTree.turnId);
  assert.equal(forked.cwd, source.cwd);
  assert.equal(forked.project, source.project, '分叉保留工作树所属项目');
});

test('going back past a long turn shows the answer before it as the preview', async () => {
  const first = await host.service.send({ requestId: 'p1', from: user, create: { agent: 'claude', kind: 'chat' }, text: '一' });
  answer(claude, '最早的回答');
  const long = await send(first.conversationId, '做很多步');
  for (let step = 0; step < 250; step += 1) claude.latest.emit({ type: 'item', nativeId: `s${step}`, kind: 'command', status: 'completed', data: { command: 'ls' } });
  answer(claude, '很长的一轮做完了');
  await host.service.rewind(first.conversationId, long.turnId, user);
  assert.equal(host.store.conversation(first.conversationId)?.preview, '最早的回答');
});
