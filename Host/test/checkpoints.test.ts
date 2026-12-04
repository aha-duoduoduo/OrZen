import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import type { Host } from '../src/app.ts';
import { checkpoints } from '../src/extensions/checkpoints/index.ts';
import { run as gitWithInput } from '../src/extensions/checkpoints/cleanup.ts';
import { connect, FakeDriver, PROGRAMS_MS, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let repository: string;
let driver: FakeDriver;
let host: Host;
/// The clock old snapshots are judged by.
let clock: number;
const run = promisify(execFile);
const git = async (...args: string[]) => (await run('git', ['-C', repository, ...args])).stdout;

beforeEach(async () => {
  directory = temporaryDirectory();
  repository = join(directory.path, 'repo');
  mkdirSync(repository);
  await git('init', '-q');
  writeFileSync(join(repository, 'a.txt'), 'one\n');
  writeFileSync(join(repository, 'c.txt'), 'gone soon\n');
  writeFileSync(join(repository, '.gitignore'), 'ignored.log\n');
  await git('add', '-A');
  await git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start');
  driver = new FakeDriver();
  clock = Date.now();
  host = await testHost(directory.path, [driver], [checkpoints({ now: () => clock })]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const turnItem = (conversationId: string, turnId: string) => waitFor(() =>
  host.store.recentItems(conversationId, 50).find(item => item.kind === 'x.checkpoints.turn' && item.turnId === turnId), PROGRAMS_MS);

test('each turn records the files it changed, and files go back to how they were before a turn', async () => {
  const sent = await host.service.send({ requestId: 'r', from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: repository }, text: '改文件' });
  // The agent works while the user has something staged of their own.
  writeFileSync(join(repository, 'a.txt'), 'one\ntwo\n');
  writeFileSync(join(repository, 'b.txt'), 'new\n');
  rmSync(join(repository, 'c.txt'));
  writeFileSync(join(repository, 'ignored.log'), 'noise\n');
  driver.latest.end();
  const item = await turnItem(sent.conversationId, sent.turnId);
  const files = (item.data.files as { path: string; status: string; added: number | null; removed: number | null }[]).map(file => [file.path, file.status, file.added, file.removed]);
  assert.deepEqual(files, [['a.txt', 'M', 1, 0], ['b.txt', 'A', 1, 0], ['c.txt', 'D', 0, 1]], '忽略的文件不算');

  const client = await connect(host.port);
  const diff = await client.call('checkpoints.diff', { conversationId: sent.conversationId, turnId: sent.turnId, path: 'a.txt' });
  assert.match(diff.patch, /\+two/);
  const whole = await client.call('checkpoints.diff', { conversationId: sent.conversationId });
  assert.equal(whole.files.length, 3);

  // Made after the turn, by none of its turns: not put back.
  writeFileSync(join(repository, 'later.txt'), 'made after the turn\n');
  const preview = await client.call('checkpoints.restore', { conversationId: sent.conversationId, turnId: sent.turnId });
  const patch = await client.call('checkpoints.restore', { conversationId: sent.conversationId, turnId: sent.turnId, previewPath: 'a.txt' });
  assert.match(patch.patch, /-two/);
  assert.ok(!patch.patch.includes('later.txt'));
  assert.equal(patch.truncated, false);
  // The path is taken as it is, not as a pattern matching several files.
  assert.equal((await client.call('checkpoints.restore', { conversationId: sent.conversationId, turnId: sent.turnId, previewPath: '*.txt' })).patch, '');
  assert.equal(preview.restored, false);
  assert.deepEqual(preview.files.map((file: { path: string }) => file.path).sort(), ['a.txt', 'b.txt', 'c.txt']);
  assert.equal(readFileSync(join(repository, 'a.txt'), 'utf8'), 'one\ntwo\n', '预览不改文件');

  await git('add', 'a.txt');
  // Made after the preview, so not in what the person agreed to: it stays.
  writeFileSync(join(repository, 'after-preview.txt'), 'not shown\n');
  const restored = await client.call('checkpoints.restore', { conversationId: sent.conversationId, turnId: sent.turnId, confirm: true,
    paths: preview.files.map((file: { path: string }) => file.path) });
  assert.equal(restored.restored, true);
  assert.equal(readFileSync(join(repository, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(readFileSync(join(repository, 'c.txt'), 'utf8'), 'gone soon\n');
  assert.ok(!existsSync(join(repository, 'b.txt')));
  assert.equal(readFileSync(join(repository, 'later.txt'), 'utf8'), 'made after the turn\n', '不是这几轮改的文件不动');
  assert.ok(existsSync(join(repository, 'ignored.log')), '从未进过快照的文件不动');
  assert.equal(readFileSync(join(repository, 'after-preview.txt'), 'utf8'), 'not shown\n', '预览里没有的文件不动');
  assert.match(await git('diff', '--cached', '--name-only'), /a\.txt/, '用户自己暂存的内容不动');
  assert.match(await git('show', `${restored.saved}:later.txt`), /made after the turn/, '还原前的状态可以找回');
  assert.match(await git('for-each-ref', 'refs/orzen/'), /\/before/);
  assert.equal((await git('log', '--oneline')).trim().split('\n').length, 1, '用户的分支不变');

  await host.service.delete(sent.conversationId);
  await waitFor(async () => await git('for-each-ref', 'refs/orzen/') === '', PROGRAMS_MS);
});

test('starting over puts files back and goes back in one step, and neither happens while another conversation in the folder waits for an answer', async () => {
  const sent = await host.service.send({ requestId: 'r', from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: repository }, text: '改文件' });
  writeFileSync(join(repository, 'a.txt'), 'changed\n');
  driver.latest.end();
  await turnItem(sent.conversationId, sent.turnId);
  const client = await connect(host.port);
  const preview = await client.call('checkpoints.restore', { conversationId: sent.conversationId, turnId: sent.turnId });
  const paths = preview.files.map((file: { path: string }) => file.path);

  const other = await host.service.send({ requestId: 'o', from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: repository }, text: '另一个' });
  const waiting = driver.latest;
  waiting.emit({ type: 'request', nativeId: 'q', respond: () => undefined, data: { request: 'question', questions: [] } });
  await waitFor(() => host.store.conversation(other.conversationId)!.status === 'waiting');
  await assert.rejects(client.call('checkpoints.startOver', { conversationId: sent.conversationId, turnId: sent.turnId, paths }), /等待批准/);
  await assert.rejects(client.call('checkpoints.restore', { conversationId: sent.conversationId, turnId: sent.turnId, confirm: true, paths }), /等待批准/);
  assert.equal(readFileSync(join(repository, 'a.txt'), 'utf8'), 'changed\n');
  assert.ok(!host.store.turn(sent.turnId)!.reverted);
  await host.service.interrupt(other.conversationId, { kind: 'user' });
  await waitFor(() => host.store.conversation(other.conversationId)!.status === 'idle');

  const done = await client.call('checkpoints.startOver', { conversationId: sent.conversationId, turnId: sent.turnId, paths, text: '重来' });
  assert.deepEqual(done.files.map((file: { path: string }) => file.path), ['a.txt']);
  assert.deepEqual(done.reverted, [sent.turnId]);
  assert.equal(readFileSync(join(repository, 'a.txt'), 'utf8'), 'one\n');
  await waitFor(() => driver.latest.sent.at(-1)?.text === '重来');
  driver.latest.end();
});

test('only the files a conversation changed itself go back, and with none, another running in the folder does not keep it from starting over', async () => {
  const client = await connect(host.port);
  // 甲 talks while 乙 changes a file in the same folder.
  const talk = await host.service.send({ requestId: 't', from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: repository }, text: '甲乙' });
  const talking = driver.latest;
  const other = await host.service.send({ requestId: 'w', from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: repository }, text: '丙丁' });
  const working = driver.latest;
  writeFileSync(join(repository, 'theirs.txt'), '戊己\n');
  talking.end();
  await turnItem(talk.conversationId, talk.turnId);
  assert.deepEqual((await client.call('checkpoints.restore', { conversationId: talk.conversationId, turnId: talk.turnId })).files, []);
  const back = await client.call('conversation.rewind', { id: talk.conversationId, turnId: talk.turnId });
  assert.deepEqual(back.reverted, [talk.turnId]);
  assert.equal(readFileSync(join(repository, 'theirs.txt'), 'utf8'), '戊己\n');

  // 甲 changes a file it names while 乙 still works: only that one is its own.
  const edit = await host.service.send({ requestId: 'e', from: { kind: 'user' }, conversationId: talk.conversationId, text: '庚辛' });
  const editing = driver.latest;
  writeFileSync(join(repository, 'a.txt'), '壬癸\n');
  editing.emit({ type: 'item', nativeId: 'edit', kind: 'file_change', status: 'completed', data: { changes: [{ path: join(repository, 'a.txt'), kind: 'update' }] } });
  writeFileSync(join(repository, 'theirs.txt'), '子丑\n');
  editing.end();
  await turnItem(talk.conversationId, edit.turnId);
  const preview = await client.call('checkpoints.restore', { conversationId: talk.conversationId, turnId: edit.turnId });
  assert.deepEqual(preview.files.map((file: { path: string }) => file.path), ['a.txt']);
  // Putting a file back waits for the folder to be quiet.
  await assert.rejects(client.call('checkpoints.startOver', { conversationId: talk.conversationId, turnId: edit.turnId, paths: ['a.txt'] }), /正在运行/);
  working.end();
  await waitFor(() => host.store.conversation(other.conversationId)!.status === 'idle');
  const done = await client.call('checkpoints.startOver', { conversationId: talk.conversationId, turnId: edit.turnId, paths: ['a.txt'] });
  assert.deepEqual(done.files.map((file: { path: string }) => file.path), ['a.txt']);
  assert.equal(readFileSync(join(repository, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(readFileSync(join(repository, 'theirs.txt'), 'utf8'), '子丑\n');
});

test('a conversation moved to another repository is snapshotted, and put back, there', async () => {
  const other = join(directory.path, 'other');
  mkdirSync(other);
  await run('git', ['-C', other, 'init', '-q']);
  writeFileSync(join(other, 'x.txt'), 'x\n');
  const first = await host.service.send({ requestId: 'm1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: repository }, text: '这里' });
  driver.latest.end();
  await turnItem(first.conversationId, first.turnId);
  await host.service.move(first.conversationId, other);
  const second = await host.service.send({ requestId: 'm2', from: { kind: 'user' }, conversationId: first.conversationId, text: '那里' });
  writeFileSync(join(other, 'x.txt'), 'changed\n');
  driver.latest.end();
  const item = await turnItem(first.conversationId, second.turnId);
  assert.deepEqual((item.data.files as { path: string }[]).map(file => file.path), ['x.txt']);
  const client = await connect(host.port);
  await client.call('checkpoints.restore', { conversationId: first.conversationId, turnId: second.turnId, confirm: true });
  assert.equal(readFileSync(join(other, 'x.txt'), 'utf8'), 'x\n');
});

test('a chat folder, which is no repository, is snapshotted in a git directory the Host keeps until its last conversation goes', async () => {
  const sent = await host.service.send({ requestId: 'c', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '写个报告' });
  const cwd = host.store.conversation(sent.conversationId)!.cwd;
  writeFileSync(join(cwd, 'outputs', 'report.md'), '# 报告\n');
  driver.latest.end();
  const item = await turnItem(sent.conversationId, sent.turnId);
  assert.deepEqual((item.data.files as { path: string }[]).map(file => file.path), ['outputs/report.md']);
  assert.ok(!existsSync(join(cwd, '.git')), '聊天文件夹里不留 .git');
  assert.equal(readdirSync(join(directory.path, 'extension-data', 'checkpoints')).filter(name => name.endsWith('.git')).length, 1);

  // A fork has its own copy of the snapshots: the original can go, and the fork still shows them.
  const fork = await host.service.fork(sent.conversationId, sent.turnId);
  const copied = host.store.conversationTurns(fork.id)[0]!;
  const forked = await waitFor(() => host.store.recentItems(fork.id, 50)
    .find(entry => entry.kind === 'x.checkpoints.turn' && (entry.data.display as { actions: unknown[] }).actions.length), PROGRAMS_MS);
  assert.deepEqual((forked.data.display as { actions: { params: unknown }[] }).actions[0]!.params, { conversationId: fork.id, turnId: copied.id });
  assert.equal(host.store.recentItems(fork.id, 50).filter(entry => entry.kind === 'x.checkpoints.turn').length, 1, '复制来的条目被更新，不是另加一条');
  await host.service.delete(sent.conversationId);
  const client = await connect(host.port);
  const diff = await client.call('checkpoints.diff', { conversationId: fork.id, turnId: copied.id });
  assert.deepEqual(diff.files.map((file: { path: string }) => file.path), ['outputs/report.md']);
  // The folder may go before the last conversation in it; the snapshots still go with that.
  rmSync(cwd, { recursive: true, force: true });
  await host.service.delete(fork.id);
  await waitFor(() => readdirSync(join(directory.path, 'extension-data', 'checkpoints')).filter(name => name.endsWith('.git')).length === 0, PROGRAMS_MS);
});

test('a file the repository does not track stays out of snapshots once it is over 10 MB', async () => {
  const sent = await host.service.send({ requestId: 'l', from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: repository }, text: '下载视频' });
  writeFileSync(join(repository, 'video.mp4'), Buffer.alloc(10 * 1024 * 1024 + 1));
  writeFileSync(join(repository, 'notes.md'), 'small\n');
  driver.latest.end();
  const item = await turnItem(sent.conversationId, sent.turnId);
  assert.deepEqual((item.data.files as { path: string }[]).map(file => file.path), ['notes.md']);
});

test('snapshots go 30 days after their turn, or 7 days after their conversation is archived, and with them what was left behind', async () => {
  const day = 24 * 60 * 60_000;
  const kept = await host.service.send({ requestId: 'k', from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: repository }, text: '改一点' });
  writeFileSync(join(repository, 'a.txt'), 'one\nkept\n');
  driver.latest.end();
  await turnItem(kept.conversationId, kept.turnId);
  const archived = await host.service.send({ requestId: 'a', from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: repository }, text: '再改一点' });
  writeFileSync(join(repository, 'a.txt'), 'one\narchived\n');
  driver.latest.end();
  await turnItem(archived.conversationId, archived.turnId);
  await host.service.update(archived.conversationId, { archived: true });
  const chat = await host.service.send({ requestId: 'c', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '写个报告' });
  writeFileSync(join(host.store.conversation(chat.conversationId)!.cwd, 'outputs', 'report.md'), '# 报告\n');
  driver.latest.end();
  await turnItem(chat.conversationId, chat.turnId);
  const snapshots = join(directory.path, 'extension-data', 'checkpoints');
  const own = join(snapshots, readdirSync(snapshots).find(name => name.endsWith('.git'))!);
  // What a git command stopped by its time limit leaves.
  const left = join(own, 'objects', 'pack', 'tmp_pack_x');
  writeFileSync(left, Buffer.alloc(1000));
  utimesSync(left, new Date(clock - 2 * 60 * 60_000), new Date(clock - 2 * 60 * 60_000));
  const client = await connect(host.port);
  const refsOf = async (conversationId: string) => (await git('for-each-ref', `refs/orzen/${conversationId}/`)).trim();

  clock += 8 * day;
  assert.deepEqual(await client.call('checkpoints.sweep', {}), { refs: 2, directories: 0, leftBytes: 1000 });
  assert.equal(await refsOf(archived.conversationId), '', '归档 7 天以上的对话的快照删掉');
  assert.notEqual(await refsOf(kept.conversationId), '');
  assert.ok(!existsSync(left));

  clock += 23 * day;
  assert.deepEqual(await client.call('checkpoints.sweep', {}), { refs: 4, directories: 1, leftBytes: 0 });
  assert.equal(await refsOf(kept.conversationId), '');
  assert.ok(!existsSync(own), '聊天文件夹的快照目录没有快照了就删掉');
  await assert.rejects(client.call('checkpoints.diff', { conversationId: kept.conversationId, turnId: kept.turnId }), /没有这一段的快照/);
});

test('git that fails before reading what is written to it fails its call, and does not stop the Host', async () => {
  // More than a pipe holds, to a command git refuses at once.
  await assert.rejects(gitWithInput(['no-such-command'], 10_000, 'delete refs/orzen/x\n'.repeat(20_000)));
});
