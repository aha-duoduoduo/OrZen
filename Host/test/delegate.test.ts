import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { delegate } from '../src/extensions/delegate/index.ts';
import { callTool, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let codex: FakeDriver;
let claude: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  codex = new FakeDriver('codex');
  claude = new FakeDriver('claude');
  host = await testHost(directory.path, [codex, claude], [delegate()]);
  host.extensions.configure('delegate', { maxDepth: 2, waitMinutes: 5 / 60 });
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

async function parent() {
  const sent = await host.service.send({ requestId: 'p1', from: { kind: 'user' }, create: { agent: 'codex', kind: 'project', cwd: directory.path }, text: '重构登录模块' });
  return { conversationId: sent.conversationId, session: codex.latest };
}

test('an agent hands a task to another agent and gets its final answer back', async () => {
  const { conversationId, session } = await parent();
  const listed = JSON.parse((await callTool(session, 'delegate_agents')).text);
  assert.deepEqual(listed.map((agent: { agent: string }) => agent.agent), ['codex', 'claude']);
  const pending = callTool(session, 'delegate_task', { agent: 'claude', model: 'opus', prompt: '审查 auth.ts 的安全问题', title: '安全审查' });
  const child = await waitFor(() => claude.sessions[0]);
  assert.equal(child.options.cwd, directory.path);
  assert.match(child.options.instructions ?? '', /You are a subagent/);
  const childId = host.store.children(conversationId)[0]!.id;
  const task = host.store.conversation(childId)!;
  assert.deepEqual(task.origin, { kind: 'extension', name: 'delegate', role: 'subagent' });
  assert.equal(task.model, 'opus');
  assert.deepEqual(host.store.latestTurn(childId)?.from, { kind: 'agent', conversationId });
  child.emit({ type: 'item', nativeId: 'r', kind: 'assistant', status: 'completed', data: { text: '发现一个 SQL 注入。' } });
  child.end();
  const result = await pending;
  assert.equal(result.isError, false);
  assert.match(result.text, /finished/);
  assert.match(result.text, /发现一个 SQL 注入。/);
  const item = host.store.itemByNativeId(conversationId, `delegate:${childId}`)!;
  assert.equal(item.kind, 'x.delegate.task');
  assert.equal(item.status, 'completed');
  assert.equal(item.turnId, host.store.latestTurn(conversationId)?.id);
  assert.equal(item.data.result, '发现一个 SQL 注入。');
});

test('a task a restart cut reports to its parent once it is continued, and the parent is told not to hand it out again', async () => {
  await host.close();
  const start = () => testHost(directory.path, [codex, claude], [delegate(), automation({ afterResetMs: 0, afterRestartMs: 0 })]);
  host = await start();
  host.extensions.configure('delegate', { waitMinutes: 0.5 });
  const { conversationId, session } = await parent();
  void callTool(session, 'delegate_task', { agent: 'claude', prompt: '跑完整测试', title: '完整测试' }).catch(() => undefined);
  await waitFor(() => claude.sessions[0]);
  const childId = host.store.children(conversationId)[0]!.id;
  await host.close();
  host = await start();
  const parentAgain = await waitFor(() => codex.sessions.find(entry => entry !== session && entry.sent.length));
  assert.match(parentAgain.sent[0]!.context.join('\n'), /A Host restart cut off your wait[\s\S]*- 完整测试 \(/);
  const childAgain = await waitFor(() => claude.sessions.find(entry => entry !== claude.sessions[0] && entry.sent.length));
  assert.deepEqual(host.store.latestTurn(childId)?.from, { kind: 'agent', conversationId });
  childAgain.emit({ type: 'item', nativeId: 'r', kind: 'assistant', status: 'completed', data: { text: '全部通过。' } });
  childAgain.end();
  parentAgain.end();
  await waitFor(() => parentAgain.sent.length === 2);
  assert.match(parentAgain.sent[1]!.text, /^\[subagent "完整测试"\] The task in conversation .+ finished\.\n\n全部通过。$/);
});

test('a task can work in its own git worktree and branch, which the caller cleans up after merging', async () => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const repository = `${directory.path}/repo`;
  mkdirSync(repository);
  const run = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' });
  run('init', '-q');
  writeFileSync(`${repository}/a.txt`, 'a');
  run('add', '.');
  run('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  const sent = await host.service.send({ requestId: 'p1', from: { kind: 'user' }, create: { agent: 'codex', kind: 'project', cwd: repository }, text: '并行开发' });
  const conversationId = sent.conversationId;
  const session = codex.latest;
  const started = await callTool(session, 'delegate_task', { prompt: '并行修改', worktree: true, wait: false });
  assert.equal(started.isError, false, started.text);
  const child = host.store.children(conversationId)[0]!;
  assert.match(child.cwd, /\.orzen\/worktrees\/[0-9a-f]{8}$/);
  assert.equal(codex.latest.options.cwd, child.cwd);
  const branch = (child.ext.delegate as { worktree: { branch: string } }).worktree.branch;
  assert.match(run('branch', '--list', branch), /orzen\//);
  assert.match(readFileSync(`${repository}/.git/info/exclude`, 'utf8'), /\.orzen\//);
  assert.equal(run('status', '--porcelain'), '');
  assert.equal((await callTool(session, 'delegate_cleanup', { conversationId: child.id })).isError, true, '运行中不能清理');
  codex.latest.end();
  assert.match((await callTool(session, 'delegate_cleanup', { conversationId: child.id })).text, /branch orzen\/.* is kept/);
  assert.equal(existsSync(child.cwd), false);
  assert.match(run('branch', '--list', branch), /orzen\//);
});

test('a task that could not start leaves no worktree or branch behind', async () => {
  const { mkdirSync, readdirSync, writeFileSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const repository = `${directory.path}/repo2`;
  mkdirSync(repository);
  const run = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { encoding: 'utf8' });
  run('init', '-q');
  writeFileSync(`${repository}/a.txt`, 'a');
  run('add', '.');
  run('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
  await host.service.send({ requestId: 'w1', from: { kind: 'user' }, create: { agent: 'codex', kind: 'project', cwd: repository }, text: '并行开发' });
  const session = codex.latest;
  codex.open = async () => { throw new Error('起不来'); };
  const started = await callTool(session, 'delegate_task', { prompt: '并行修改', worktree: true, wait: false });
  assert.equal(started.isError, true);
  assert.deepEqual(readdirSync(`${repository}/.orzen/worktrees`), []);
  assert.equal(run('branch', '--list', 'orzen/*'), '');
});

test('a subagent\'s request shows in the conversation that delegated, and answering it there answers the subagent', async () => {
  const { conversationId, session } = await parent();
  const pending = callTool(session, 'delegate_task', { agent: 'claude', prompt: '改配置' });
  const child = await waitFor(() => claude.sessions[0]);
  let answered: unknown = null;
  child.emit({
    type: 'request', nativeId: 'r1', respond: answer => { answered = answer; },
    data: { request: 'permission', action: 'file_change', tool: 'Write', input: { file_path: 'config.json' }, canAllowForSession: true }
  });
  const [copy] = host.store.pendingRequests(conversationId);
  assert.equal(copy?.data.tool, 'Write');
  const from = copy?.data.forwardedFrom as { conversationId: string; itemId: string; agent: string };
  assert.equal(from.agent, 'claude');
  assert.equal(host.store.conversation(conversationId)?.status, 'waiting');
  host.service.respond(copy!.id, { decision: 'allow' }, { kind: 'user', client: 'iPhone' });
  assert.deepEqual(answered, { decision: 'allow' });
  assert.equal(host.store.item(from.itemId)?.status, 'answered');
  assert.equal(host.store.item(copy!.id)?.status, 'answered');
  assert.equal(host.store.conversation(conversationId)?.status, 'running');

  child.emit({ type: 'request', nativeId: 'r2', respond: () => undefined, data: { request: 'question', questions: [] } });
  const [second] = host.store.pendingRequests(conversationId);
  child.emit({ type: 'item', nativeId: 'done', kind: 'assistant', status: 'completed', data: { text: '改好了' } });
  child.end();
  assert.equal(host.store.item(second!.id)?.status, 'cancelled', '子对话这一轮结束时，父对话里的副本一起取消');
  assert.match((await pending).text, /改好了/);
});

test('only the conversation that delegated a task can look at it or stop it', async () => {
  const { session } = await parent();
  await callTool(session, 'delegate_task', { agent: 'claude', prompt: '任务', wait: false });
  const child = await waitFor(() => claude.sessions.at(-1));
  const other = await callTool(child, 'delegate_stop', { conversationId: child.options.conversationId });
  assert.equal(other.isError, true);
});

