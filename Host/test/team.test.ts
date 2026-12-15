import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import type { Host } from '../src/app.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { callTool, FakeDriver, temporaryDirectory, testHost, waitFor, type FakeSession } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let claude: FakeDriver;
let codex: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  claude = new FakeDriver('claude');
  codex = new FakeDriver('codex');
  host = await testHost(directory.path, [claude, codex], [relay()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const project = (name: string) => {
  const path = `${directory.path}/${name}`;
  mkdirSync(path, { recursive: true });
  return path;
};
const open = async (agent: string, name: string, text: string, extra: { model?: string; effort?: string } = {}) => {
  const sent = await host.service.send({ requestId: `${name}:${text}`, from: { kind: 'user' }, create: { agent, kind: 'project', cwd: project(name), ...extra }, text });
  const driver = agent === 'claude' ? claude : codex;
  return { id: sent.conversationId, session: driver.latest };
};
const call = async (session: FakeSession, name: string, args: Record<string, unknown> = {}) => {
  const result = await callTool(session, name, args);
  assert.equal(result.isError, false, result.text);
  return result.text;
};
const conversation = (id: string) => host.store.conversation(id)!;
const answer = (session: FakeSession, text: string) => {
  session.emit({ type: 'item', nativeId: `a${session.sent.length}`, kind: 'assistant', status: 'completed', data: { text } });
  session.end();
};

test('a task the user hands out on the board reaches its conversation as the board\'s words, sent on the user\'s behalf', async () => {
  const lead = await open('claude', 'board', '协调');
  const web = await open('codex', 'board', '网页');
  web.session.end();
  await call(lead.session, 'team_set_role', { role: '协调', coordinator: true });
  await call(lead.session, 'team_set_role', { conversation: web.id, role: '网页' });
  lead.session.end();
  const user = { kind: 'user' as const, client: 'iPhone', deviceId: 'd1' };
  const task = await host.extensions.methods.get('relay.addTask')!({ cwd: project('board'), title: '换播放器', for: '网页' }, { connectionId: null, user }) as { id: string };
  const item = await waitFor(() => host.store.recentItems(web.id, 20).find(entry => entry.kind === 'user' && String(entry.data.text).startsWith(`任务 ${task.id}`)));
  assert.deepEqual(item.data.from, { ...user, via: 'relay' });
});

test('a conversation is found by its name as it is now or was, its own project first, and a new one takes the sender\'s agent and model, with high effort', async () => {
  const a = await open('claude', 'web', '网页', { model: 'small', effort: 'low' });
  const b = await open('codex', 'web', '安卓');
  b.session.end();
  await host.service.update(b.id, { title: 'App 卡顿优化' });
  await host.service.update(b.id, { title: 'Android 应用' });
  const elsewhere = await open('codex', 'other', '别处');
  elsewhere.session.end();
  await host.service.update(elsewhere.id, { title: 'Android 应用' });

  const sent = await call(a.session, 'conversation_send', { text: '看一下卡顿', to: 'App 卡顿优化' });
  assert.match(sent, /called "Android 应用" now, no longer "App 卡顿优化"/);
  assert.equal(b.session.sent.at(-1)?.text, '看一下卡顿');
  // The same name in another project: this project's wins.
  await call(a.session, 'conversation_send', { text: '再看一下', to: 'android 应用' });
  assert.equal(b.session.steered.at(-1)?.text, '再看一下');
  const listed = JSON.parse(await call(a.session, 'project_conversations')).projects[0].conversations;
  assert.deepEqual(listed.find((entry: { conversationId: string }) => entry.conversationId === b.id).formerTitles, ['App 卡顿优化']);

  await call(a.session, 'conversation_send', { text: '做弹幕', project: project('web'), title: '弹幕' });
  const same = host.store.conversations().find(entry => entry.title === '弹幕')!;
  assert.deepEqual([same.agent, same.model, same.effort, same.parentId], ['claude', 'small', 'high', null]);
  await call(a.session, 'conversation_send', { text: '做电视版', project: project('web'), title: '电视', agent: 'codex' });
  const other = host.store.conversations().find(entry => entry.title === '电视')!;
  assert.deepEqual([other.agent, other.model, other.effort], ['codex', null, 'high']);
  await call(a.session, 'conversation_send', { text: '做手表版', project: project('web'), title: '手表', effort: 'low' });
  assert.equal(host.store.conversations().find(entry => entry.title === '手表')?.effort, 'low');
});

test('a busy conversation answers at once, into the sender\'s running turn, and its turn\'s end sends nothing more when no work followed', async () => {
  const a = await open('claude', 'web', '开始');
  const b = await open('codex', 'app', '在忙');
  await call(a.session, 'conversation_send', { text: '接口要改吗？', to: b.id });
  assert.equal(b.session.steered[0]?.text, '接口要改吗？');
  assert.match(b.session.steered[0]?.context[0] ?? '', /conversation_reply/);

  const replied = await call(b.session, 'conversation_reply', { text: '不用改' });
  assert.match(replied, /if this answer is all it needs, end the turn/);
  // The sender is running: the answer joins its turn.
  assert.equal(a.session.steered.at(-1)?.text, '不用改');
  assert.equal(host.store.recentItems(a.id, 20).find(item => item.kind === 'x.relay.sent')?.status, 'completed');
  // Answering it again is a second answer, not refused.
  await call(b.session, 'conversation_reply', { text: '确定不用改' });
  assert.equal(a.session.steered.at(-1)?.text, '确定不用改');

  answer(b.session, '我这边的活做完了');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal([...a.session.sent, ...a.session.steered].filter(input => input.text === '我这边的活做完了').length, 0);
});

test('an answer at once that only says it got the message does not take the place of the work\'s result, which still goes back when the turn ends', async () => {
  const a = await open('claude', 'web', '开始');
  const b = await open('codex', 'app', '在忙');
  await call(a.session, 'conversation_send', { text: '把截图做出来', to: b.id });
  await call(a.session, 'conversation_send', { text: '深色也要', to: b.id });
  assert.equal(b.session.steered.length, 2);
  await call(b.session, 'conversation_reply', { text: '收到' });
  assert.equal(a.session.steered.at(-1)?.text, '收到');

  // It goes on with what was asked: a step after the answer, then the result.
  b.session.emit({ type: 'item', nativeId: 'shot', kind: 'command', status: 'completed', data: { command: 'screenshot', output: '' } });
  answer(b.session, '截图做好了，深色浅色都有');
  const result = () => [...a.session.sent, ...a.session.steered].filter(input => input.text === '截图做好了，深色浅色都有');
  await waitFor(() => result().length > 0);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(result().length, 1, '两条消息来自同一方，结果只送一次');
});

test('roles, a task board with notices, a release others are told of, and a role handed to a new conversation', async () => {
  const lead = await open('claude', 'ifn', '协调');
  const web = await open('codex', 'ifn', '网页');
  web.session.end();
  const app = await open('codex', 'ifn', '安卓');
  app.session.end();
  await call(lead.session, 'team_set_role', { role: '协调', coordinator: true });
  await call(lead.session, 'team_set_role', { conversation: web.id, role: '网页' });
  await call(lead.session, 'team_set_role', { conversation: app.id, role: 'Android App' });
  const roles = JSON.parse(await call(lead.session, 'project_conversations')).projects[0].conversations
    .map((entry: { role?: string; coordinator?: boolean }) => [entry.role, entry.coordinator ?? false]);
  assert.deepEqual(roles.sort(), [['Android App', false], ['协调', true], ['网页', false]]);

  // A task for a role reaches that conversation as a message; its role is news when its turn starts.
  const task = JSON.parse(await call(lead.session, 'team_task_add', { title: '4K 缺分片时换 1080P', for: '网页', release: '1.0.21' }));
  const web2 = claude.sessions.length;
  await waitFor(() => codex.sessions.some(session => session.sent.some(input => input.text.startsWith(`任务 ${task.id}`))));
  const given = codex.sessions.flatMap(session => session.sent).find(input => input.text.startsWith(`任务 ${task.id}`))!;
  assert.ok(given.context.some(text => /Your role in this project is now "网页"/.test(text)));
  assert.equal(claude.sessions.length, web2);

  // Another task, done by a conversation that was not asked: its creator hears; the release done, the coordinator hears.
  const second = JSON.parse(await call(lead.session, 'team_task_add', { title: '安卓也换', release: '1.0.21' }));
  const webSession = codex.sessions.find(session => session.sent.some(input => input.text.startsWith(`任务 ${task.id}`)))!;
  await call(webSession, 'team_task_update', { id: task.id, status: 'done', note: '已合并' });
  const appTurn = await host.service.send({ requestId: 'app-go', from: { kind: 'user' }, conversationId: app.id, text: '做安卓那条' });
  assert.ok(appTurn);
  const appSession = codex.latest;
  await call(appSession, 'team_task_update', { id: second.id, status: 'done', note: '也合并了' });
  answer(appSession, '好了');
  await waitFor(() => [...lead.session.steered, ...lead.session.sent].some(input => input.text.includes('版本 1.0.21 的 2 个任务都已完成')));
  assert.ok([...lead.session.steered, ...lead.session.sent].some(input => input.text.includes(`任务 ${second.id}「安卓也换」已完成：也合并了`)));

  // A release: the others are told when their turns start.
  await call(lead.session, 'release_begin', { note: '1.0.21' });
  assert.equal((await callTool(appSession, 'release_begin', {})).isError, true);
  await host.service.send({ requestId: 'app-next', from: { kind: 'user' }, conversationId: app.id, text: '下一件' });
  assert.ok(codex.latest.sent.at(-1)?.context.some(text => /is releasing this project/.test(text)));
  await call(lead.session, 'release_end');

  // The coordinator hands its role over; it is archived when its turn ends.
  const handed = await call(lead.session, 'role_handover', { summary: '当前进度：1.0.21 已发版。' });
  const heir = host.store.conversations().find(entry => entry.id !== lead.id && (entry.ext.relay as { coordinator?: boolean } | undefined)?.coordinator)!;
  assert.match(handed, new RegExp(heir.id));
  assert.deepEqual([heir.agent, heir.cwd, (heir.ext.relay as { role: string }).role], ['claude', project('ifn'), '协调']);
  // Its first turn runs as the coordinator it took over from.
  const heirSession = await waitFor(() => claude.sessions.find(session => session.options.cwd === project('ifn') && session !== lead.session && /接手/.test(session.sent[0]?.text ?? '')));
  assert.match(heirSession.options.instructions ?? '', /It coordinates the project's conversations/);
  assert.equal(conversation(lead.id).ext.relay ?? null, null);
  lead.session.end();
  await waitFor(() => conversation(lead.id).archivedAt !== null);
});

test('a proposed conversation starts only when the user chooses it on the card', async () => {
  const a = await open('claude', 'ifn', '巡检');
  await call(a.session, 'conversation_propose', { title: 'Android 卡顿', role: 'Android 卡顿', text: '分析 App 的卡顿' });
  const [card] = host.store.pendingRequests(a.id);
  assert.match(String(card?.data.title), /建议新开对话：Android 卡顿/);
  host.service.respond(card!.id, { choice: 'start' }, { kind: 'user' });
  const started = await waitFor(() => host.store.conversations().find(entry => entry.title === 'Android 卡顿'));
  assert.deepEqual([started.agent, started.cwd, (started.ext.relay as { role: string }).role], ['claude', project('ifn'), 'Android 卡顿']);
  assert.equal(claude.latest.sent[0]?.text, '分析 App 的卡顿');
});

test('a conversation works in a worktree of its own, closed only once its branch is merged', async () => {
  const repository = project('repo');
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'start');
  const a = await open('claude', 'repo', '改代码');
  const opened = await call(a.session, 'worktree_open');
  const { worktree } = conversation(a.id).ext.relay as { worktree: { path: string; branch: string } };
  assert.match(opened, new RegExp(worktree.branch));
  writeFileSync(`${worktree.path}/x.txt`, 'x');
  execFileSync('git', ['-C', worktree.path, 'add', '.']);
  execFileSync('git', ['-C', worktree.path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x']);
  const entry = async () => JSON.parse((await callTool(a.session, 'project_conversations')).text).projects[0].conversations[0].worktree;
  assert.equal((await entry()).merged, false);
  assert.equal((await callTool(a.session, 'worktree_close')).isError, true);
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', '--no-ff', '--no-edit', worktree.branch);
  assert.equal((await entry()).merged, true);
  await call(a.session, 'worktree_close');
  assert.equal(existsSync(worktree.path), false);
  assert.equal(git('branch', '--list', worktree.branch).trim(), '');
});

test('a worktree whose state cannot be read in full, or that git will not remove, is neither deleted nor forgotten', async () => {
  const repository = project('repo');
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'start');
  const a = await open('claude', 'repo', '改代码');
  await call(a.session, 'worktree_open');
  const registered = () => (conversation(a.id).ext.relay as { worktree?: { path: string; branch: string } } | undefined)?.worktree;
  const worktree = registered()!;
  // A fresh branch is merged; more than a megabyte of `git status` once read as clean. The files
  // are written a batch at a time: written at one go, a loaded machine held this process (the
  // Host's too) past the server's five seconds of keep-alive, and the next call took the
  // connection the server was closing ("fetch failed").
  const names = Array.from({ length: 26_000 }, (_, index) => `${worktree.path}/untracked-file-with-a-long-name-${String(index).padStart(6, '0')}.txt`);
  for (let start = 0; start < names.length; start += 500) await Promise.all(names.slice(start, start + 500).map(name => writeFile(name, '')));
  assert.match((await callTool(a.session, 'worktree_close')).text, /uncommitted/);
  assert.ok(existsSync(`${worktree.path}/untracked-file-with-a-long-name-000000.txt`), '没有被强制删除');
  assert.ok(registered());
  await promisify(execFile)('git', ['-C', worktree.path, 'clean', '-fq']);

  // git refuses to remove it: it stays registered, to close again.
  git('worktree', 'lock', worktree.path);
  const refused = await callTool(a.session, 'worktree_close');
  assert.equal(refused.isError, true);
  assert.ok(existsSync(worktree.path) && registered());
  git('worktree', 'unlock', worktree.path);
  await call(a.session, 'worktree_close');
  assert.equal(existsSync(worktree.path), false);
  assert.equal(registered(), undefined);
});

test('with a message queued behind it, the running turn is still the one a tool finds', async () => {
  const lead = await open('claude', 'queued', '先做这个');
  await host.service.send({ requestId: 'q', from: { kind: 'user' }, conversationId: lead.id, text: '然后做这个', delivery: 'queue' });
  assert.match(await call(lead.session, 'notify_user', { message: '好了' }), /The user started this turn/);
  lead.session.end();
});

test('a message that joins a turn ending at once still gets that turn\'s answer', async () => {
  const a = await open('claude', 'fast-a', '开始');
  const b = await open('codex', 'fast-b', '在忙');
  b.session.steer = async input => {
    b.session.steered.push(input);
    answer(b.session, '马上答完');
  };
  await call(a.session, 'conversation_send', { text: '快问一句', to: b.id });
  await waitFor(() => [...a.session.sent, ...a.session.steered].some(input => input.text === '马上答完'));
  await waitFor(() => host.store.recentItems(a.id, 20).find(item => item.kind === 'x.relay.sent')?.status === 'completed');
  a.session.end();
});

test('a task that could not be handed to a conversation is not shown as its, and handing it again to the same one sends nothing', async () => {
  const lead = await open('claude', 'tasks', '协调');
  const busy = await open('codex', 'tasks', '在忙');
  await call(lead.session, 'team_set_role', { conversation: busy.id, role: '网页' });
  busy.session.steer = async () => { throw new Error('现在不能插话'); };
  const refused = await callTool(lead.session, 'team_task_add', { title: '换播放器', for: '网页' });
  assert.equal(refused.isError, true);
  const board = JSON.parse(await call(lead.session, 'team_tasks')).tasks as { title: string; for: string | null }[];
  assert.deepEqual(board.map(task => [task.title, task.for]), [['换播放器', null]]);

  busy.session.end();
  const task = JSON.parse(await call(lead.session, 'team_task_add', { title: '换字幕', for: '网页' }));
  await waitFor(() => codex.latest.sent.some(input => input.text.startsWith(`任务 ${task.id}`)));
  const sent = codex.sessions.flatMap(session => [...session.sent, ...session.steered]).length;
  await call(lead.session, 'team_task_update', { id: task.id, for: '网页' });
  assert.equal(codex.sessions.flatMap(session => [...session.sent, ...session.steered]).length, sent);
});

// A task long done and only waiting for the user was handed on with its first details alone, and the
// member set out to do it again (2026-12-13).
test('a task handed on says where it stands and its latest note before its first details', async () => {
  const lead = await open('claude', 'handed-on', '协调');
  const first = await open('codex', 'handed-on', '网页');
  const next = await open('codex', 'handed-on', '官网');
  first.session.end();
  next.session.end();
  const task = JSON.parse(await call(lead.session, 'team_task_add', { title: '换首页', details: '去重写首页', for: first.id }));
  await call(lead.session, 'team_task_update', { id: task.id, status: 'blocked', note: '已经写好，等用户决定' });
  await call(lead.session, 'team_task_update', { id: task.id, for: next.id });
  const given = await waitFor(() => host.store.recentItems(next.id, 20).find(entry => entry.kind === 'user' && String(entry.data.text).startsWith(`任务 ${task.id}`)));
  assert.match(String(given.data.text), /之前由「网页」负责[^]*受阻[^]*现在不用动手[^]*已经写好，等用户决定[^]*去重写首页/);
});

// One board came to over 50,000 characters, the finished tasks and all details with it, each time
// it was listed (2026-12-12).
test('the board lists what is not done and how it begins; one task is whole by its id', async () => {
  const lead = await open('claude', 'long-board', '协调');
  const details = `${'说明'.repeat(400)}结尾`;
  const add = (title: string) => call(lead.session, 'team_task_add', { title, details });
  const [first, second] = [JSON.parse(await add('甲')), JSON.parse(await add('乙'))];
  const updated = await call(lead.session, 'team_task_update', { id: first.id, status: 'done', note: '做完'.repeat(200) });
  assert.deepEqual(JSON.parse(updated), { id: first.id, title: '甲', status: 'done', for: null });

  const listed = await call(lead.session, 'team_tasks');
  assert.deepEqual(JSON.parse(listed).tasks.map((task: { id: string }) => task.id), [second.id]);
  assert.match(JSON.parse(listed).done, /^1 done/);
  assert.equal(listed.includes('结尾'), false);
  assert.equal(JSON.parse(await call(lead.session, 'team_tasks', { id: second.id })).details, details);
  assert.deepEqual(JSON.parse(await call(lead.session, 'team_tasks', { done: true })).done.map((task: { title: string }) => task.title), ['甲']);
});
