import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { delegate } from '../src/extensions/delegate/index.ts';
import * as transitions from '../src/core/transitions/index.ts';
import { callTool, FakeDriver, type FakeSession, temporaryDirectory, testHost, waitFor } from './helpers.ts';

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

test('a task\'s name titles its conversation, and one with no name keeps its prompt\'s first line', async () => {
  const { conversationId, session } = await parent();
  await callTool(session, 'delegate_task', { agent: 'claude', prompt: '审查 auth.ts 的安全问题\n重点看登录', title: '安全审查', wait: false });
  await callTool(session, 'delegate_task', { agent: 'claude', prompt: '写测试\n覆盖登录', wait: false });
  const [named, unnamed] = host.store.children(conversationId);
  assert.deepEqual([named?.title, named?.titleSource], ['安全审查', 'generated']);
  assert.deepEqual([unnamed?.title, unnamed?.titleSource], ['写测试', 'auto']);
});

test('tasks handed out before take their name as title once the Host starts, unless someone named them', async () => {
  const { conversationId, session } = await parent();
  const long = `给登录模块的每个接口都补上参数校验，${'并为每个错误写清楚提示'.repeat(5)}`;
  for (const args of [{ prompt: '审查 auth.ts 的安全问题', title: '安全审查' }, { prompt: '整理日志格式', title: '日志' }, { prompt: long }]) {
    await callTool(session, 'delegate_task', { agent: 'claude', wait: false, ...args });
  }
  const [old, renamed, unnamed] = host.store.children(conversationId).map(child => child.id);
  // As it was before tasks titled their conversations: the prompt's first line.
  host.store.write(tx => transitions.updateConversation(tx, old!, { title: '审查 auth.ts 的安全问题', titleSource: 'auto' }));
  await host.service.update(renamed!, { title: '我起的名字' });
  const cut = host.store.conversation(unnamed!)!.title;
  assert.notEqual(cut, long.slice(0, 60));
  await host.close();
  host = await testHost(directory.path, [codex, claude], [delegate()]);
  const titled = (id: string) => [host.store.conversation(id)?.title, host.store.conversation(id)?.titleSource];
  assert.deepEqual(titled(old!), ['安全审查', 'generated']);
  assert.deepEqual(titled(renamed!), ['我起的名字', 'user']);
  assert.deepEqual(titled(unnamed!), [cut, 'auto']);
});

test('a task can run in the background, take follow-ups, and be listed', async () => {
  const { conversationId, session } = await parent();
  const started = await callTool(session, 'delegate_task', { agent: 'claude', prompt: '写测试', wait: false });
  assert.match(started.text, /delegate_result/);
  const childId = host.store.children(conversationId)[0]!.id;
  const child = claude.latest;
  const result = callTool(session, 'delegate_result', { conversationId: childId });
  child.emit({ type: 'item', nativeId: 'r1', kind: 'assistant', status: 'completed', data: { text: '写好了 3 个测试。' } });
  child.end();
  assert.match((await result).text, /写好了 3 个测试。/);
  const reply = callTool(session, 'delegate_send', { conversationId: childId, text: '再加一个边界情况' });
  await waitFor(() => child.sent.length === 2);
  assert.equal(child.sent[1]?.text, '再加一个边界情况');
  child.emit({ type: 'item', nativeId: 'r2', kind: 'assistant', status: 'completed', data: { text: '加好了。' } });
  child.end();
  assert.match((await reply).text, /加好了。/);
  const listed = JSON.parse((await callTool(session, 'delegate_list')).text);
  assert.deepEqual(listed.map((task: { conversationId: string; lastTurn: string }) => [task.conversationId, task.lastTurn]), [[childId, 'completed']]);
  assert.equal((await callTool(session, 'delegate_result', { conversationId })).isError, true);
});

test('a result no call took goes to the parent as a message once its turn ends', async () => {
  const { conversationId, session } = await parent();
  await callTool(session, 'delegate_task', { agent: 'claude', prompt: '跑完整测试', title: '完整测试', wait: false });
  const child = claude.latest;
  child.emit({ type: 'item', nativeId: 'r', kind: 'assistant', status: 'completed', data: { text: '全部通过。' } });
  child.end();
  session.end();
  await waitFor(() => session.sent.length === 2);
  const childId = host.store.children(conversationId)[0]!.id;
  assert.match(session.sent[1]!.text, /^\[subagent "完整测试"\] The task in conversation .+ finished\.\n\n全部通过。$/);
  assert.deepEqual(host.store.latestTurn(conversationId)?.from, { kind: 'agent', conversationId: childId });
});

test('a conversation goes on while a subagent works on what its agent sent, and no longer once that stops', async () => {
  const { conversationId, session } = await parent();
  await callTool(session, 'delegate_task', { agent: 'claude', prompt: '跑完整测试', title: '完整测试', wait: false });
  session.end();
  await waitFor(() => host.store.conversation(conversationId)?.status === 'idle');
  assert.equal(host.store.conversation(conversationId)?.continues, 'subagent');
  // Stopped, it reports nothing, so nothing goes on.
  claude.latest.end('interrupted');
  await waitFor(() => host.store.conversation(conversationId)?.continues === null);
  assert.equal(host.store.conversation(conversationId)?.status, 'idle');
});

test('subagents go only so deep, and a wait that runs out says the task still runs', async () => {
  const { session } = await parent();
  const first = callTool(session, 'delegate_task', { prompt: '第一层', timeoutSeconds: 0.2 });
  const level1 = await waitFor(() => codex.sessions[1]);
  assert.match((await first).text, /still running/);
  const second = callTool(level1, 'delegate_task', { prompt: '第二层', wait: false });
  assert.equal((await second).isError, false);
  const level2 = await waitFor(() => codex.sessions[2]);
  const third = await callTool(level2, 'delegate_task', { prompt: '第三层' });
  assert.equal(third.isError, true);
  assert.match(third.text, /2 levels/);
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

test('a worktree needs a git repository', async () => {
  const { session } = await parent();
  const result = await callTool(session, 'delegate_task', { prompt: 'x', worktree: true });
  assert.equal(result.isError, true);
  assert.match(result.text, /git 仓库/);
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

/// A task of the parent's that ended a turn with a command going on in the background.
async function heldTask(args: Record<string, unknown> = {}) {
  const { conversationId, session } = await parent();
  const call = callTool(session, 'delegate_task', { agent: 'claude', prompt: '跑一个长脚本', title: '长脚本', ...args });
  const child = await waitFor(() => claude.sessions.at(-1));
  const childId = host.store.children(conversationId)[0]!.id;
  child.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '脚本在后台运行。' } });
  child.backgroundWork = true;
  child.end();
  await waitFor(() => host.store.conversation(childId)?.continues === 'background');
  return { conversationId, session, call, child, childId };
}

/// A turn the task starts by itself, as when its command ends or is due a check.
function ownTurn(child: FakeSession, text: string, nativeId: string, stillRunning: boolean) {
  child.emit({ type: 'turnStarted' });
  child.emit({ type: 'item', nativeId, kind: 'assistant', status: 'completed', data: { text } });
  child.backgroundWork = stillRunning;
  child.end();
}

test('a task with a command left in the background is not done: the wait goes on past checks, to its last answer', async () => {
  const { conversationId, session, call, child, childId } = await heldTask();
  const item = () => host.store.recentItems(conversationId, 50).find(entry => entry.kind === 'x.delegate.task');
  assert.equal(item()?.status, 'running');
  ownTurn(child, '还在跑，继续等。', 'a2', true);
  await waitFor(() => host.store.conversationTurns(childId).length === 2 && host.store.latestTurn(childId)?.status === 'completed');
  assert.equal(JSON.parse((await callTool(session, 'delegate_list')).text)[0].status, 'running');
  ownTurn(child, '脚本结束，全部通过。', 'a3', false);
  const answer = await call;
  assert.match(answer.text, /finished\.\n\n脚本结束，全部通过。$/);
  await waitFor(() => item()?.status === 'completed');
  assert.equal(host.store.conversation(childId)?.continues, null);
});

test('a wait that runs out on a task in the background says what it is doing, and the answer comes as one message after the checks', async () => {
  const { conversationId, session, call, child, childId } = await heldTask({ timeoutSeconds: 0.3 });
  assert.match((await call).text, /still running\. A command it left in the background is still running\./);
  session.end();
  await waitFor(() => host.store.conversation(conversationId)?.continues === 'subagent');
  ownTurn(child, '还在跑。', 'a2', true);
  await waitFor(() => host.store.conversationTurns(childId).length === 2 && host.store.latestTurn(childId)?.status === 'completed');
  assert.equal(session.sent.length, 1, 'a check does not reach the parent');
  ownTurn(child, '做完了。', 'a3', false);
  await waitFor(() => session.sent.length === 2);
  assert.match(session.sent[1]!.text, /^\[subagent "长脚本"\] The task in conversation .+ finished\.\n\n做完了。$/);
});

test('a task whose background work ends with no answer after it tells its parent, in place of leaving it waiting', async () => {
  const { session, call, child } = await heldTask({ wait: false });
  await call;
  session.end();
  child.emit({ type: 'ended', error: null });
  await waitFor(() => session.sent.length === 2);
  assert.match(session.sent[1]!.text, /has ended, with no answer after it[\s\S]*脚本在后台运行。$/);
});

test('a restart that cuts a task\'s background work tells its parent once the Host is back', async () => {
  const { conversationId, session, call } = await heldTask({ wait: false });
  await call;
  session.end();
  await waitFor(() => host.store.conversation(conversationId)?.continues === 'subagent');
  await host.close();
  host = await testHost(directory.path, [codex, claude], [delegate()]);
  const parentAgain = await waitFor(() => codex.sessions.find(entry => entry !== session && entry.sent.length));
  assert.match(parentAgain.sent[0]!.text, /has ended, with no answer after it/);
});

test('a wake-up the task set for itself is not work it still has to finish', async () => {
  const { conversationId, session } = await parent();
  const call = callTool(session, 'delegate_task', { agent: 'claude', prompt: '定时看一下', title: '定时' });
  const child = await waitFor(() => claude.sessions.at(-1));
  child.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '已约好。' } });
  child.backgroundWork = true;
  child.wakeupsOnly = true;
  child.end();
  assert.match((await call).text, /finished\.\n\n已约好。$/);
  assert.equal(host.store.conversation(host.store.children(conversationId)[0]!.id)?.continues, 'wakeup');
  session.end();
  await waitFor(() => host.store.conversation(conversationId)?.status === 'idle');
  assert.equal(host.store.conversation(conversationId)?.continues, null);
});

test('a parent\'s agent can see what its task is doing, stop it while it hangs in a step, and have it go on', async () => {
  const { conversationId, session } = await parent();
  const call = callTool(session, 'delegate_task', { agent: 'claude', prompt: '跑脚本', title: '脚本', wait: false });
  await call;
  const child = await waitFor(() => claude.sessions.at(-1));
  const childId = host.store.children(conversationId)[0]!.id;
  child.emit({ type: 'item', nativeId: 'c1', kind: 'command', status: 'running', data: { command: 'python3 stuck.py' } });
  const state = JSON.parse((await callTool(session, 'delegate_inspect', { conversationId: childId })).text);
  assert.equal(state.status, 'running');
  assert.match(state.steps[0], /\$ python3 stuck\.py \(running for \d+s\)/);
  assert.match(state.recent.join('\n'), /\[message\] 跑脚本/);
  const stopping = callTool(session, 'delegate_stop', { conversationId: childId });
  await waitFor(() => child.interrupted === 1);
  child.end('interrupted');
  assert.match((await stopping).text, /Stopped the task/);
  const going = callTool(session, 'delegate_send', { conversationId: childId, text: '换个办法', wait: false });
  await going;
  await waitFor(() => claude.latest.sent.at(-1)?.text === '换个办法');
});

test('stopping a task ends what it runs in the background, which a top conversation\'s stop leaves alone', async () => {
  const { session, call, child, childId } = await heldTask({ timeoutSeconds: 0.1 });
  await call;
  const stopped = await callTool(session, 'delegate_stop', { conversationId: childId });
  assert.match(stopped.text, /Stopped the task/);
  assert.equal(child.closed, true);
  assert.equal(host.store.conversation(childId)?.continues, null);
  assert.equal(session.sent.length, 1, 'it asked for this, and hears nothing more');
  assert.equal(JSON.parse((await callTool(session, 'delegate_list')).text)[0].lastTurn, 'interrupted');
  session.backgroundWork = true;
  await host.service.interrupt(session.options.conversationId, { kind: 'user' });
  assert.equal(session.closed, false);
});

test('only the conversation that delegated a task can look at it or stop it', async () => {
  const { session } = await parent();
  await callTool(session, 'delegate_task', { agent: 'claude', prompt: '任务', wait: false });
  const child = await waitFor(() => claude.sessions.at(-1));
  const other = await callTool(child, 'delegate_stop', { conversationId: child.options.conversationId });
  assert.equal(other.isError, true);
});

test('a running task that records nothing for a while is reported to its parent, once', async () => {
  await host.close();
  host = await testHost(directory.path, [codex, claude], [delegate()]);
  host.extensions.configure('delegate', { quietMinutes: 0.2 / 60 });
  const { session } = await parent();
  await callTool(session, 'delegate_task', { agent: 'claude', prompt: '任务', title: '安静的任务', wait: false });
  session.end();
  await waitFor(() => session.sent.length === 2, 3_000);
  assert.match(session.sent[1]!.text, /^\[subagent "安静的任务"\] This task may be stuck: .*delegate_inspect/s);
  session.end();
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(session.sent.length, 2);
});
