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

  const task = JSON.parse(await call(lead.session, 'team_task_add', { title: '4K 缺分片时换 1080P', for: '网页', release: '1.0.21' }));
  const web2 = claude.sessions.length;
  await waitFor(() => codex.sessions.some(session => session.sent.some(input => input.text.startsWith(`任务 ${task.id}`))));
  const given = codex.sessions.flatMap(session => session.sent).find(input => input.text.startsWith(`任务 ${task.id}`))!;
  assert.ok(given.context.some(text => /Your role in this project is now "网页"/.test(text)));
  assert.equal(claude.sessions.length, web2);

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

  await call(lead.session, 'release_begin', { note: '1.0.21' });
  assert.equal((await callTool(appSession, 'release_begin', {})).isError, true);
  await host.service.send({ requestId: 'app-next', from: { kind: 'user' }, conversationId: app.id, text: '下一件' });
  assert.ok(codex.latest.sent.at(-1)?.context.some(text => /is releasing this project/.test(text)));
  await call(lead.session, 'release_end');

  const handed = await call(lead.session, 'role_handover', { summary: '当前进度：1.0.21 已发版。' });
  const heir = host.store.conversations().find(entry => entry.id !== lead.id && (entry.ext.relay as { coordinator?: boolean } | undefined)?.coordinator)!;
  assert.match(handed, new RegExp(heir.id));
  assert.deepEqual([heir.agent, heir.cwd, (heir.ext.relay as { role: string }).role], ['claude', project('ifn'), '协调']);
  const heirSession = await waitFor(() => claude.sessions.find(session => session.options.cwd === project('ifn') && session !== lead.session && /接手/.test(session.sent[0]?.text ?? '')));
  assert.match(heirSession.options.instructions ?? '', /It coordinates the project's conversations/);
  assert.equal(conversation(lead.id).ext.relay ?? null, null);
  lead.session.end();
  await waitFor(() => conversation(lead.id).archivedAt !== null);
});

// 2026-12-25: conversations kept from merging by a release slept and looked again for 1.1 hours in
// all, since nothing told them it had ended.
test('a release that ends, or whose conversation is archived or deleted, wakes those it refused, and no others', async () => {
  const lead = await open('claude', 'ifn', '发版');
  const web = await open('codex', 'ifn', '网页');
  const app = await open('codex', 'ifn', '安卓');
  app.session.end();
  const woken = (id: string) => host.store.turnsSince(id, 0).filter(turn => turn.input.text.includes('发布已经结束')).length;

  await call(lead.session, 'release_begin', { note: '1.0.21' });
  assert.equal((await callTool(web.session, 'release_begin', {})).isError, true);
  assert.equal((await callTool(web.session, 'release_begin', {})).isError, true);
  answer(web.session, '等合并');
  await call(lead.session, 'release_end');
  await waitFor(() => woken(web.id) === 1);
  const webSession = codex.sessions.find(session => session.sent.some(input => input.text.includes('发布已经结束')))!;
  await call(webSession, 'release_begin');
  answer(webSession, '合并了一半');

  assert.equal((await callTool(lead.session, 'release_begin', {})).isError, true);
  lead.session.end();
  await host.service.update(web.id, { archived: true });
  await waitFor(() => woken(lead.id) === 1);

  const last = await open('claude', 'ifn', '再发版');
  await call(last.session, 'release_begin');
  assert.equal((await callTool(claude.sessions.find(session => session.options.conversationId === lead.id)!, 'release_begin', {})).isError, true);
  answer(claude.sessions.filter(session => session.options.conversationId === lead.id).at(-1)!, '等合并');
  answer(last.session, '发到一半');
  await host.service.delete(last.id);
  await waitFor(() => woken(lead.id) === 2);
  assert.deepEqual([woken(web.id), woken(app.id)], [1, 0]);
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

  git('worktree', 'lock', worktree.path);
  const refused = await callTool(a.session, 'worktree_close');
  assert.equal(refused.isError, true);
  assert.ok(existsSync(worktree.path) && registered());
  git('worktree', 'unlock', worktree.path);
  await call(a.session, 'worktree_close');
  assert.equal(existsSync(worktree.path), false);
  assert.equal(registered(), undefined);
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

test('a conversation another one starts thinks at medium, or its model\'s default without one; a role handed over keeps its effort', async () => {
  claude.models = [{ id: 'big', name: 'Big', efforts: ['low', 'medium', 'high', 'xhigh'] }];
  codex.models = [{ id: 'flash', name: 'Flash', efforts: ['off', 'low', 'high', 'max'] }];
  const started = async (args: Record<string, unknown>) => {
    const title = `新开 ${host.store.conversations().length}`;
    await call(lead.session, 'conversation_send', { text: '开始', project: project('ifn'), title, ...args });
    return host.store.conversations().find(entry => entry.title === title)!.effort ?? null;
  };
  const lead = await open('claude', 'ifn', '协调', { model: 'big', effort: 'xhigh' });
  assert.equal(await started({}), 'medium');
  assert.equal(await started({ effort: 'high' }), 'high');
  assert.equal(await started({ agent: 'codex', model: 'flash' }), null);

  await call(lead.session, 'team_set_role', { role: '协调', coordinator: true });
  await call(lead.session, 'role_handover', { summary: '接着做' });
  const heir = host.store.conversations().find(entry => entry.id !== lead.id && entry.title === '协调')!;
  assert.deepEqual([heir.model, heir.effort], ['big', 'xhigh']);
  await waitFor(() => claude.sessions.find(session => /接手/.test(session.sent[0]?.text ?? '')));
  lead.session.end();
  await waitFor(() => conversation(lead.id).archivedAt !== null);
});

// 2026-12-26: found by a review; the conversation handed over is archived, which ends its commands,
// and the new one waited for results that never came.
test('a role is not handed over while work of the conversation runs in the background, unless that may end', async () => {
  const lead = await open('claude', 'ifn', '协调');
  await call(lead.session, 'team_set_role', { role: '协调', coordinator: true });
  lead.session.backgroundWork = true;
  const refused = await callTool(lead.session, 'role_handover', { summary: '接着做' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /background/);
  assert.equal(host.store.conversations().length, 1);
  await call(lead.session, 'role_handover', { summary: '接着做', end_background: true });
  await waitFor(() => claude.sessions.find(session => /接手/.test(session.sent[0]?.text ?? '')));
  lead.session.end();
  await waitFor(() => conversation(lead.id).archivedAt !== null);
});
