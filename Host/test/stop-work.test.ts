// 2026-12-28: after a stop, the commands and subagents of the stopped turn went on, unseen, and
// after its message was edited and sent again too. Each agent leaves something else running.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { ClaudeSession } from '../src/agents/claude/session.ts';
import { commandShells, endSessions } from '../src/agents/claude/shells.ts';
import { CodexWork } from '../src/agents/codex/work.ts';
import type { AgentEvent } from '../src/contracts/agents.ts';
import { WorkLeft } from '../src/contracts/errors.ts';
import { delegate } from '../src/extensions/delegate/index.ts';
import { fakeClaude } from './fake-claude-query.ts';
import { callTool, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

const user = { kind: 'user' as const };

/// Answers as `codex app-server` 0.180.0 does: a command ends, and says so, only once terminated.
function codex() {
  const terminals = new Map<string, { threadId: string; turnId: string }>();
  const ended: string[] = [];
  const parents = new Map([['sub', 'main'], ['old-sub', 'main']]);
  const turns = new Map<string, string>();
  const work: CodexWork = new CodexWork({
    alive: true,
    request: async (method: string, params: Record<string, any>) => {
      if (method === 'turn/interrupt') {
        ended.push(params.turnId);
        work.note('turn/completed', { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted' } });
      }
      if (method === 'thread/backgroundTerminals/list') {
        return { data: [...terminals].filter(([, at]) => at.threadId === params.threadId).map(([itemId]) => ({ itemId, processId: `p-${itemId}` })), nextCursor: null };
      }
      if (method === 'thread/backgroundTerminals/terminate') {
        const itemId = params.processId.slice(2);
        ended.push(itemId);
        setTimeout(() => work.note('item/completed', { threadId: params.threadId, item: { type: 'commandExecution', id: itemId } }), 20);
        terminals.delete(itemId);
      }
      return {};
    }
  } as never, id => parents.get(id), () => undefined);
  return {
    work, ended, parents,
    turn: (threadId: string, id: string) => { turns.set(threadId, id); work.note('turn/started', { threadId, turn: { id } }); },
    over: (threadId: string) => work.note('turn/completed', { threadId, turn: { id: turns.get(threadId) } }),
    command: (threadId: string, id: string) => {
      terminals.set(id, { threadId, turnId: turns.get(threadId)! });
      work.note('item/started', { threadId, turnId: turns.get(threadId), item: { type: 'commandExecution', id } });
    }
  };
}

test('stopping a Codex turn ends its commands, its subagents and theirs, and leaves what an earlier turn started', async () => {
  const { work, ended, parents, turn, over, command } = codex();
  turn('main', 't1');
  command('main', 'old');
  turn('old-sub', 's0');
  command('old-sub', 'old-sub-command');
  over('main');
  turn('main', 't2');
  command('main', 'new');
  turn('sub', 's1');
  command('sub', 'sub-command');
  over('main');
  await work.stopTurns(new Set(['t2']));
  assert.deepEqual(ended.sort(), ['new', 's1', 'sub-command']);
  // The conversation's turn went on in another of Codex's, and it knows the last alone.
  turn('main', 't3');
  command('main', 'third');
  over('main');
  turn('main', 't4');
  over('main');
  work.oneTurn(['t3', 't4']);
  await work.stopTurns(new Set(['t4']));
  assert.deepEqual(ended.splice(ended.indexOf('third'), 1), ['third']);
  command('sub', 'late');
  await waitFor(() => ended.includes('late'));
  // Closing the session let go of its subagents, as after a try to go back that failed.
  parents.clear();
  await work.stopThread('main');
  assert.deepEqual(ended.sort(), ['late', 'new', 'old', 'old-sub-command', 's0', 's1', 'sub-command'], 'going back ends the rest');
});

test('a command\'s jobs detached from its shell end with it, though each has a process group of its own', async () => {
  // As Claude Code starts one: a session of its own, its command naming the shell's snapshot.
  const shell = spawn('/bin/bash', ['-c', ': /shell-snapshots/; set -m; (nohup sleep 97 >/dev/null 2>&1 & echo $!); sleep 98'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const detached = Number(await new Promise(resolve => shell.stdout!.once('data', data => resolve(String(data)))));
  const alive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };
  try {
    const shells = await commandShells(process.pid);
    assert.deepEqual(shells, [shell.pid]);
    shell.kill('SIGKILL');
    await new Promise(resolve => shell.once('exit', resolve));
    assert.ok(alive(detached));
    await endSessions(shells);
    assert.ok(!alive(detached));
  } finally {
    for (const pid of [detached, -shell.pid!]) try { process.kill(pid, 'SIGKILL'); } catch { /* ended */ }
  }
});

test('stopping a Claude Code turn ends the tasks it put in the background, not an earlier one\'s, and is not over before they have ended', async () => {
  const claude = fakeClaude();
  const home = mkdtempSync(join(tmpdir(), 'claude-stop-'));
  const events: AgentEvent[] = [];
  const stopped: string[] = [];
  const session = await ClaudeSession.open({
    conversationId: 'c1', nativeId: null, state: null, cwd: home, model: null, effort: null, permissionMode: null,
    instructions: null, mcpServers: [], attachmentDirectory: home
  }, event => events.push(event), {
    query: input => Object.assign(claude.make(input.prompt), {
      stopTask: async (id: string) => { stopped.push(id); }
    }),
    claudePath: 'claude', progressSummaries: false, environment: async () => ({ CLAUDE_CONFIG_DIR: home }), log: () => {}
  });
  const tasks = (...ids: string[]) => claude.say({ type: 'system', subtype: 'background_tasks_changed', tasks: ids.map(id => ({ task_id: id, task_type: 'local_bash' })) });
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));
  const ends = () => events.filter(event => event.type === 'turnEnded').length;
  const over = () => claude.say({ type: 'result', subtype: 'success', is_error: false, result: '', modelUsage: {} });
  try {
    await session.send({ messageId: 'm1', text: 'zebra', attachments: [], context: [] });
    tasks('old');
    over();
    await waitFor(() => ends() === 1);
    await session.send({ messageId: 'm2', text: 'quartz', attachments: [], context: [] });
    tasks('old', 'new');
    await settle();
    let stops = false;
    const stopping = session.interrupt().then(() => { stops = true; });
    await waitFor(() => stopped.length);
    over();
    await settle();
    assert.deepEqual([stopped, stops], [['new'], false], 'it may write files until it has ended');
    tasks('old');
    await stopping;
    await waitFor(() => ends() === 2);
    assert.equal(session.backgroundWork, true, 'the earlier one goes on');
    const since = Date.now() + 5;
    await new Promise(resolve => setTimeout(resolve, 10));
    tasks('old', 'later');
    await settle();
    const ending = session.endBackground(at => at >= since);
    await waitFor(() => stopped.length === 2);
    tasks('old');
    await ending;
    assert.deepEqual([stopped, session.backgroundWork], [['new', 'later'], true], 'one is ended by when it began, though its turn is over');
  } finally {
    await session.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('stopping a turn stops the tasks it gave out, not those an earlier turn did, and files go back only once the rest has ended', async () => {
  const directory = temporaryDirectory();
  const agent = new FakeDriver('codex');
  const helper = new FakeDriver('claude');
  const host = await testHost(directory.path, [agent, helper], [delegate()]);
  try {
    const first = await host.service.send({ requestId: 'p1', from: user, create: { agent: 'codex', kind: 'project', cwd: directory.path }, text: 'zebra' });
    const id = first.conversationId;
    const session = await waitFor(() => agent.sessions.at(-1));
    await callTool(session, 'delegate_task', { agent: 'claude', prompt: '甲', wait: false });
    const earlier = await waitFor(() => helper.sessions[0]);
    session.end();
    const second = await host.service.send({ requestId: 'p2', from: user, conversationId: id, text: 'quartz' });
    await callTool(session, 'delegate_task', { agent: 'claude', prompt: '乙', wait: false });
    const later = await waitFor(() => helper.sessions[1]);
    // It takes a while to end, and the turn that gave it out goes on until it has.
    later.interrupt = async () => { later.interrupted += 1; setTimeout(() => later.end('interrupted'), 100); };
    const stopping = host.service.interrupt(id, user);
    await waitFor(() => later.interrupted === 1);
    assert.equal(host.store.turn(second.turnId)?.status, 'running');
    await stopping;
    assert.deepEqual([host.store.turn(second.turnId)?.status, earlier.interrupted], ['interrupted', 0]);

    const third = await host.service.send({ requestId: 'p3', from: user, conversationId: id, text: 'apple' });
    await callTool(session, 'delegate_task', { agent: 'claude', prompt: '丙', wait: false });
    const answered = await waitFor(() => helper.sessions[2]);
    answered.end();
    await host.service.send({ requestId: 'p4', from: user, conversationId: answered.options.conversationId, text: 'plum' });
    await host.service.interrupt(id, user);
    assert.equal(answered.interrupted, 0, 'the user asked for that themselves');

    const order: string[] = [];
    let ends = false;
    Object.assign(agent, { endWork: async () => {
      if (!ends) throw new WorkLeft('still runs');
      await new Promise(resolve => setTimeout(resolve, 30));
      order.push('ended');
    } });
    const back = () => host.service.rewind(id, third.turnId, user, undefined, async () => { order.push('files'); });
    await assert.rejects(back(), /没有停下/);
    assert.deepEqual([order, host.store.turn(third.turnId)?.reverted ?? null], [[], null]);
    ends = true;
    await back();
    assert.deepEqual(order, ['ended', 'files']);
  } finally {
    await host.close();
    directory.remove();
  }
});

test('work a stop does not end is told of, counts as going on, and keeps files from going back until closing ends it', async () => {
  const directory = temporaryDirectory();
  const agent = new FakeDriver('codex');
  const host = await testHost(directory.path, [agent], []);
  try {
    const { conversationId: id, turnId } = await host.service.send({ requestId: 'p1', from: user, create: { agent: 'codex', kind: 'project', cwd: directory.path }, text: 'zebra' });
    const session = await waitFor(() => agent.sessions.at(-1));
    let ends = false;
    session.interrupt = async () => { session.end('interrupted'); throw new WorkLeft('still runs'); };
    session.close = async () => { if (!ends) throw new WorkLeft('still runs'); };
    await host.service.interrupt(id, user);
    const record = () => host.store.conversation(id)!;
    assert.deepEqual([host.store.turn(turnId)?.status, record().continues], ['interrupted', 'background']);
    assert.ok(host.store.conversationItems(id).some(item => item.kind === 'notice' && /没有停下/.test(String(item.data.text))));
    let restored = false;
    const back = () => host.service.rewind(id, turnId, user, undefined, async () => { restored = true; });
    await assert.rejects(back(), /没有停下/);
    assert.deepEqual([restored, record().continues], [false, 'background']);
    await assert.rejects(host.service.update(id, { archived: true }), /没有停下/);
    assert.equal(record().archivedAt, null, 'put away, it could be neither seen nor stopped');
    // One that shows nothing: only the agent, asked, says that a command goes on.
    const { conversationId: quiet } = await host.service.send({ requestId: 'p2', from: user, create: { agent: 'codex', kind: 'project', cwd: directory.path }, text: 'plum' });
    (await waitFor(() => agent.sessions.find(one => one !== session))).end();
    let asked = 0;
    Object.assign(agent, { endWork: async () => { asked += 1; if (!ends) throw new WorkLeft('still runs'); } });
    await assert.rejects(host.service.update(quiet, { archived: true }), /没有停下/);
    assert.deepEqual([asked, host.store.conversation(quiet)?.archivedAt], [1, null]);
    ends = true;
    await back();
    assert.equal(restored, true);
    await host.service.update(quiet, { archived: true });
    assert.ok(host.store.conversation(quiet)?.archivedAt);
  } finally {
    await host.close();
    directory.remove();
  }
});

test('going back is refused as well when the agent does not say whether its work ended', async () => {
  const directory = temporaryDirectory();
  const agent = new FakeDriver('codex');
  const host = await testHost(directory.path, [agent], []);
  try {
    const { conversationId: id, turnId } = await host.service.send({ requestId: 'p1', from: user, create: { agent: 'codex', kind: 'project', cwd: directory.path }, text: 'zebra' });
    const session = await waitFor(() => agent.sessions.at(-1));
    session.end();
    Object.assign(agent, { endWork: async () => { throw new Error('no answer'); } });
    let restored = false;
    await assert.rejects(host.service.rewind(id, turnId, user, undefined, async () => { restored = true; }), /没有停下/);
    assert.deepEqual([restored, session.closed], [false, false], 'its session stays, for the next try to end what runs in it');
  } finally {
    await host.close();
    directory.remove();
  }
});

test('a stop that is never answered holds up neither the next message nor its turn', async () => {
  const directory = temporaryDirectory();
  const agent = new FakeDriver('codex');
  const host = await testHost(directory.path, [agent], []);
  const say = (text: string, conversationId?: string) => host.service.send({
    requestId: text, from: user, ...(conversationId ? { conversationId } : { create: { agent: 'codex', kind: 'project' as const, cwd: directory.path } }), text
  });
  const statuses = (id: string) => host.store.conversationTurns(id).map(turn => turn.status);
  try {
    const { conversationId: id } = await say('zebra');
    const first = await waitFor(() => agent.sessions.at(-1));
    first.end();
    // Its machine is away: neither the message nor the stop gets an answer.
    first.send = (_input, signal?: AbortSignal) => new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('away'))));
    first.interrupt = () => new Promise(() => undefined);
    const lost = say('plum', id);
    await waitFor(() => host.store.runningTurn(id));
    await new Promise(resolve => setTimeout(resolve, 20));
    void host.service.interrupt(id, user);
    await lost;
    assert.deepEqual(statuses(id), ['completed', 'interrupted']);
    await say('quartz', id);
    const second = await waitFor(() => agent.sessions[1]);
    const before = JSON.stringify([host.store.conversationItems(id), host.store.conversation(id)]);
    first.emit({ type: 'item', nativeId: 'late', kind: 'assistant', status: 'completed', data: { text: 'late' } });
    first.emit({ type: 'info', model: 'other', permissionMode: 'plan' });
    first.end('failed');
    assert.equal(JSON.stringify([host.store.conversationItems(id), host.store.conversation(id)]), before, 'nothing the given up session says is of a later turn');
    second.end();
    assert.deepEqual(statuses(id), ['completed', 'interrupted', 'completed']);

    await say('apple', id);
    second.interrupt = async () => {
      second.end('interrupted');
      second.emit({ type: 'turnStarted' });
      return new Promise(() => undefined);
    };
    mock.timers.enable({ apis: ['setTimeout'] });
    const stopping = host.service.interrupt(id, user);
    await new Promise(resolve => setImmediate(resolve));
    mock.timers.tick(15_000);
    await stopping;
    mock.timers.tick(15_000);
    mock.timers.reset();
    assert.deepEqual(statuses(id), ['completed', 'interrupted', 'completed', 'interrupted'], 'no turn is left running with nothing behind it');
  } finally {
    mock.timers.reset();
    await host.close();
    directory.remove();
  }
});

test('of what a stopped turn gave out, what its tasks gave out in turn ends too, and what the user took over goes on', { timeout: 30_000 }, async () => {
  const directory = temporaryDirectory();
  execFileSync('git', ['init', '-q', directory.path]);
  execFileSync('git', ['-C', directory.path, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'start']);
  const agent = new FakeDriver('codex');
  const helper = new FakeDriver('claude');
  const host = await testHost(directory.path, [agent, helper], [delegate()]);
  let asked = 0;
  const say = (conversationId: string | null, text: string, delivery?: 'queue' | 'steer') => host.service.send({
    requestId: `s${asked += 1}`, from: user, text, ...(delivery ? { delivery } : {}),
    ...(conversationId ? { conversationId } : { create: { agent: 'codex', kind: 'project' as const, cwd: directory.path } })
  });
  const give = async (from: { session: typeof agent.sessions[number] }, prompt: string) => {
    const before = helper.sessions.length;
    await callTool(from.session, 'delegate_task', { agent: 'claude', prompt, wait: false });
    const session = await waitFor(() => helper.sessions[before]);
    return { session, id: session.options.conversationId };
  };
  try {
    const { conversationId: id } = await say(null, 'zebra');
    const main = { session: await waitFor(() => agent.sessions[0]) };
    const queued = await give(main, 'a');
    await say(queued.id, 'plum', 'queue');
    const taken = await give(main, 'b');
    await say(taken.id, 'quartz', 'steer');
    const answered = await give(main, 'c');
    const below = await give(answered, 'd');
    answered.session.end();
    await host.service.interrupt(id, user);
    assert.deepEqual([queued, taken, answered, below].map(task => task.session.interrupted), [1, 0, 0, 1]);
    assert.equal(host.store.runningTurn(taken.id)?.status, 'running');
    assert.equal(host.store.latestTurn(queued.id)?.status, 'queued', 'what the user has waiting there stays');

    // One has answered, and its agent does not say that what it started goes on.
    await say(id, 'cherry');
    const quiet = await give(main, 'f');
    quiet.session.end('completed', { nativeTurnId: 'n1' });
    const ended: unknown[] = [];
    Object.assign(helper, { endWork: async (nativeId: string, turns?: string[]) => { ended.push([nativeId, turns]); } });
    // Another answered, and works again on what the task it gave out in turn came to.
    const woken = await give(main, 'g');
    const teller = await give(woken, 'h');
    woken.session.end();
    teller.session.end();
    await waitFor(() => host.store.runningTurn(woken.id));
    await waitFor(() => woken.session.sent.length === 2);
    await host.service.interrupt(id, user);
    assert.deepEqual(ended, [[quiet.session.nativeId, ['n1']]]);
    assert.deepEqual([woken.session.interrupted, host.store.runningTurn(woken.id)], [1, null]);

    // Its folder is still being made as the turn is stopped.
    await say(id, 'apple');
    const tasks = host.store.children(id).length;
    const giving = callTool(main.session, 'delegate_task', { agent: 'claude', prompt: 'e', worktree: true, wait: false });
    await waitFor(() => { try { return readdirSync(join(directory.path, '.orzen')).length; } catch { return 0; } });
    await host.service.interrupt(id, user);
    assert.equal((await giving).isError, true);
    assert.equal(host.store.children(id).length, tasks);
    assert.deepEqual(readdirSync(join(directory.path, '.orzen', 'worktrees')), []);
  } finally {
    await host.close();
    directory.remove();
  }
});

test('a stopped turn takes back its work in a task and leaves the user\'s there; stopping the task itself ends all, and says so when it did not', { timeout: 30_000 }, async () => {
  const directory = temporaryDirectory();
  const agent = new FakeDriver('codex');
  const helper = new FakeDriver('claude');
  const host = await testHost(directory.path, [agent, helper], [delegate()]);
  const ended: unknown[] = [];
  let ends = true;
  Object.assign(helper, { endWork: async (_id: string, turns?: string[]) => { ended.push(turns ?? 'all'); if (!ends) throw new WorkLeft('still runs'); } });
  let asked = 0;
  const say = (conversationId: string | null, text: string) => host.service.send({
    requestId: `s${asked += 1}`, from: user, text,
    ...(conversationId ? { conversationId } : { create: { agent: 'codex', kind: 'project' as const, cwd: directory.path } })
  });
  try {
    const { conversationId: id } = await say(null, 'zebra');
    const main = await waitFor(() => agent.sessions[0]);
    await callTool(main, 'delegate_task', { agent: 'claude', prompt: 'a', wait: false });
    const task = await waitFor(() => helper.sessions[0]);
    const child = task.options.conversationId;
    task.end('completed', { nativeTurnId: 'n1' });
    main.end();
    // The user leaves something running there; then the task works again for a turn that is stopped.
    await say(child, 'plum');
    task.backgroundWork = true;
    task.end('completed', { nativeTurnId: 'n2' });
    await say(id, 'quartz');
    await callTool(main, 'delegate_send', { conversationId: child, text: 'b', wait: false });
    await waitFor(() => task.sent.at(-1)?.text === 'b');
    await host.service.interrupt(id, user);
    assert.deepEqual([task.interrupted, task.closed, ended], [1, false, []]);
    assert.equal(host.store.conversation(child)?.continues, 'background', 'what the user left there goes on');

    // It answered, and shows nothing of what it left.
    task.backgroundWork = false;
    await say(id, 'apple');
    await callTool(main, 'delegate_send', { conversationId: child, text: 'c', wait: false });
    task.end('completed', { nativeTurnId: 'n3' });
    ends = false;
    assert.equal((await callTool(main, 'delegate_stop', { conversationId: child })).isError, true);
    ends = true;
    assert.equal((await callTool(main, 'delegate_stop', { conversationId: child })).isError, false);
    assert.ok(ended.length >= 2 && ended.every(turns => turns === 'all'));
  } finally {
    await host.close();
    directory.remove();
  }
});

test('a task whose agent cannot tell its work apart, one stopped while the user writes there, and one that does not stop', { timeout: 60_000 }, async () => {
  const directory = temporaryDirectory();
  const agent = new FakeDriver('codex');
  const helper = new FakeDriver('claude');
  const host = await testHost(directory.path, [agent, helper], [delegate()]);
  let asked = 0;
  const say = (conversationId: string | null, text: string, delivery?: 'queue') => host.service.send({
    requestId: `s${asked += 1}`, from: user, text, ...(delivery ? { delivery } : {}),
    ...(conversationId ? { conversationId } : { create: { agent: 'codex', kind: 'project' as const, cwd: directory.path } })
  });
  const notices = (id: string) => host.store.conversationItems(id).filter(item => item.kind === 'notice' && item.data.level === 'warning').length;
  try {
    const { conversationId: id } = await say(null, 'zebra');
    const main = await waitFor(() => agent.sessions[0]);
    const give = async (prompt: string) => {
      const before = helper.sessions.length;
      await callTool(main, 'delegate_task', { agent: 'claude', prompt, wait: false });
      const session = await waitFor(() => helper.sessions[before]);
      return { session, id: session.options.conversationId };
    };
    // As DeepSeek: what it left is not known, and goes with its process.
    const alone = await give('a');
    Object.assign(alone.session, { stopsWhole: true });
    alone.session.end();
    await host.service.interrupt(id, user);
    assert.deepEqual([alone.session.closed, notices(id)], [true, 0]);

    await say(id, 'lemon');
    const slowly = await give('j');
    const closed = Promise.withResolvers<void>();
    Object.assign(slowly.session, { stopsWhole: true, close: () => closed.promise });
    slowly.session.end();
    const closes = host.service.interrupt(slowly.id, user);
    await waitFor(() => host.service.backgroundTasks(slowly.id));
    closed.resolve();
    await closes;
    assert.equal(host.service.backgroundTasks(slowly.id), false);
    main.end();

    await say(id, 'plum');
    const shared = await give('b');
    const kept: (boolean | undefined)[] = [];
    Object.assign(shared.session, { stopsWhole: true, interrupt: async (keepOthers?: boolean) => { kept.push(keepOthers); shared.session.end('interrupted'); } });
    shared.session.end();
    await say(shared.id, 'quartz');
    shared.session.end();
    await callTool(main, 'delegate_send', { conversationId: shared.id, text: 'c', wait: false });
    await host.service.interrupt(id, user);
    assert.deepEqual([kept, shared.session.closed, notices(id)], [[true], false, 1], 'the user may have something running there');

    // A message of the user's that waited runs after the task given later: what it starts is theirs.
    await say(id, 'cherry');
    const queued = await give('d');
    await say(queued.id, 'kiwi', 'queue');
    await host.service.interrupt(queued.id, user);
    let begun: ((at: number) => boolean) | undefined;
    Object.assign(queued.session, { endBackground: async (which: typeof begun) => { begun = which; } });
    const held = host.store.latestTurn(queued.id)!;
    await callTool(main, 'delegate_send', { conversationId: queued.id, text: 'e', wait: false });
    await waitFor(() => queued.session.sent.at(-1)?.text === 'e');
    const during = Date.now();
    await new Promise(resolve => setTimeout(resolve, 5));
    queued.session.end();
    await waitFor(() => host.store.turn(held.id)?.status === 'running');
    await new Promise(resolve => setTimeout(resolve, 5));
    await host.service.interrupt(id, user);
    assert.deepEqual([begun!(during), begun!(Date.now())], [true, false]);
    assert.equal(host.store.turn(held.id)?.status, 'running');

    // The user writes there while the task is being stopped.
    await say(id, 'apple');
    const slow = await give('f');
    slow.session.interrupt = async () => { slow.session.interrupted += 1; setTimeout(() => slow.session.end('interrupted'), 100); };
    const stopping = callTool(main, 'delegate_stop', { conversationId: slow.id });
    await waitFor(() => slow.session.interrupted === 1);
    const theirs = say(slow.id, 'mango');
    assert.equal((await stopping).isError, false);
    assert.deepEqual([slow.session.interrupted, host.store.turn((await theirs).turnId)?.status], [1, 'running']);

    // Stopped with the message still on its way, its machine away: the next waits for all of the stop.
    const away = await give('h');
    away.session.end();
    away.session.send = (_input, signal?: AbortSignal) => new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('away'))));
    const answer = Promise.withResolvers<void>();
    away.session.interrupt = () => answer.promise;
    const lost = say(away.id, 'fig');
    await waitFor(() => host.store.runningTurn(away.id));
    await new Promise(resolve => setTimeout(resolve, 20));
    const ending = host.service.interrupt(away.id, user);
    await lost;
    const after = say(away.id, 'lime');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(host.store.runningTurn(away.id), null);
    answer.resolve();
    await ending;
    assert.equal(host.store.turn((await after).turnId)?.status, 'running');
    assert.equal(helper.sessions.at(-1)?.closed, false);

    // Its session does not close: neither the stop succeeds nor do files go back.
    const third = await say(id, 'grape', 'queue');
    // What a task came to waits before it.
    await waitFor(() => {
      const runs = host.store.turn(third.turnId)?.status === 'running';
      if (!runs) main.end();
      return runs;
    });
    const stuck = await give('g');
    let ends = false;
    stuck.session.interrupt = async () => { stuck.session.end('interrupted'); throw new WorkLeft('still runs'); };
    stuck.session.close = async () => { if (!ends) throw new WorkLeft('still runs'); };
    // That none of its tasks is left says nothing of what the stop did not see end.
    Object.assign(stuck.session, { endBackground: async () => undefined });
    await assert.rejects(host.service.interrupt(stuck.id, user), /没有停下/);
    main.end();
    let restored = false;
    const back = () => host.service.rewind(id, third.turnId, user, undefined, async () => { restored = true; });
    await assert.rejects(back(), /没有停下/);
    assert.equal(restored, false);
    ends = true;
    await back();
    assert.equal(restored, true);
  } finally {
    await host.close();
    directory.remove();
  }
});
