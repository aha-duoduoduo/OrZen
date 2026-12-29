import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, test } from 'node:test';
import { AgentProcesses } from '../src/agents/processes.ts';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { startHost, type Host } from '../src/app.ts';
import { WorkLeft } from '../src/contracts/errors.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { delegate } from '../src/extensions/delegate/index.ts';
import { packageVersion } from '../src/server/version.ts';
import { callTool, cuttableRoute, enrollMachines, FakeDriver, freePort, machineConfig, temporaryDirectory, waitFor, type FakeSession } from './helpers.ts';

// Commands an agent borrowed from another machine runs here. What breaks here is not seen: a result
// lost, told twice, or a process of another's killed.

const user = { kind: 'user' as const };
const environment = async () => ({ ...process.env, SHELL: '/bin/sh', PATH: `${cwd}/bin:${process.env.PATH}` });
let directory: ReturnType<typeof temporaryDirectory>;
let way: Awaited<ReturnType<typeof cuttableRoute>>;
let port: number;
let mac: FakeDriver;
let macCodex: FakeDriver;
let pi: FakeDriver;
let codex: RemoteDriver;
let lender: Host;
let here: Host;
let cwd: string;

const startLender = async () => {
  mac = new FakeDriver('claude-code');
  macCodex = new FakeDriver('codex');
  lender = await startHost({
    config: { ...await machineConfig(join(directory.path, 'lender'), 'Mac', port), routes: [way.route] }, agents: [mac, macCodex], remote: { runs: [mac, macCodex] },
    log: () => undefined, version: packageVersion()
  });
};
const startHere = async (own?: number, { limits = {}, resumeMs = 50 }: { limits?: object; resumeMs?: number } = {}) => {
  const driver = new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment, log: () => {}, searchMs: 1000 });
  codex = new RemoteDriver({ agent: 'codex', name: 'Codex', environment, log: () => {} });
  pi = new FakeDriver('pi');
  here = await startHost({
    config: { ...await machineConfig(join(directory.path, 'here'), 'HK', own), routes: [] }, agents: [driver, codex, pi], extensions: [delegate(), automation({ afterRestartMs: resumeMs, followUpRecheckMs: 50 })],
    processes: new AgentProcesses(join(directory.path, 'here', 'agent-processes'), () => undefined),
    remote: { uses: [driver, codex], commandLimits: { moveAfterMs: 400, pollMs: 50, ...limits }, commandResults: { recheckMs: 100, afterRestartMs: 50 } }, log: () => undefined, version: packageVersion()
  });
};

beforeEach(async () => {
  directory = temporaryDirectory();
  cwd = realpathSync(directory.path);
  port = await freePort();
  way = await cuttableRoute(port);
  await startLender();
  await startHere();
  enrollMachines([lender, here]);
  assert.ok(await here.machines.ready(lender.info.id, 10_000));
});

afterEach(async () => {
  await here.close();
  await lender.close();
  way.close();
  directory.remove();
});

const say = async (text: string, conversationId?: string) => {
  const sent = await here.service.send({ requestId: crypto.randomUUID(), from: user, ...(conversationId ? { conversationId } : { create: { agent: 'claude-code', kind: 'project', cwd } }), text });
  return { ...sent, session: await waitFor(() => mac.sessions.find(session => session.sent.some(input => input.text === text))) };
};
const tool = async (session: FakeSession, name: string, args: Record<string, unknown>) => {
  const server = session.options.mcpServers.find(entry => entry.name === 'machine') as { url: string };
  const answer = await fetch(server.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  return ((await answer.json()) as { result: { content: { text: string }[]; isError?: boolean } }).result;
};
const bash = async (session: FakeSession, args: Record<string, unknown>) => (await tool(session, 'Bash', args)).content[0]!.text;
const over = async (session: FakeSession, turnId: string) => {
  session.end();
  await waitFor(() => here.store.turn(turnId)?.status === 'completed');
};
const told = (id: string) => here.store.conversationItems(id).filter(item => !item.deleted && item.kind === 'user' && (item.data.from as { kind?: string }).kind === 'extension').map(item => String(item.data.text)).filter(text => text.includes('后台'));
const group = (text: string) => Number(/kill -9 -- -(\d+)/.exec(text)![1]);
const alive = (pid: number) => { try { process.kill(-pid, 0); return true; } catch { return false; } };
const settled = () => new Promise(resolve => setTimeout(resolve, 600));

test('a command still running goes to the background, and its conversation, its turn over, is told once what it came to, with the whole output kept here', { timeout: 30_000 }, async () => {
  const { conversationId: id, turnId, session } = await say('编译');
  const moved = await bash(session, { command: `echo first; while [ ! -e ${cwd}/go ]; do sleep 0.05; done; echo last-line; exit 3`, timeout: 60_000 });
  assert.match(moved, /^first\n/);
  assert.match(moved, /moved to the background as bg-1/);
  await over(session, turnId);
  assert.equal(here.store.conversation(id)?.continues, 'background');
  await bash(session, { command: `touch ${cwd}/go` });
  await waitFor(() => told(id).length === 1);
  const [text] = told(id);
  assert.match(text!, /ended with exit code 3/);
  assert.match(text!, /last-line/);
  assert.equal(readFileSync(/Full output: (.+)/.exec(text!)![1]!, 'utf8'), 'first\nlast-line\n');
  await waitFor(() => here.store.latestTurn(id)?.status === 'running');
  mac.latest.end();
  await waitFor(() => here.store.conversation(id)?.status === 'idle');
  assert.equal(here.store.conversation(id)?.continues ?? null, null);
  await settled();
  assert.equal(told(id).length, 1);

  const asked = await bash(session, { command: 'sleep 0.2; echo quick', run_in_background: true });
  assert.match(asked, /^Runs in the background as bg-\d+/);
  await waitFor(() => told(id).length === 2);
});

test('a result that comes while the machines are apart, or after the lending one restarted, is told once they are together again, once', { timeout: 60_000 }, async () => {
  const { conversationId: id, turnId, session } = await say('编译');
  const command = (name: string) => `while [ ! -e ${cwd}/${name} ]; do sleep 0.05; done; echo out-${name}`;
  await bash(session, { command: command('apart'), run_in_background: true });
  await bash(session, { command: command('restart'), run_in_background: true });
  await over(session, turnId);

  way.cut();
  await waitFor(() => here.machines.find(lender.info.id)?.online === false, 10_000);
  await here.service.exportConversation(id).then(() => assert.fail(), () => undefined);
  spawn('touch', [`${cwd}/apart`]);
  await settled();
  assert.equal(told(id).length, 0);
  way.reopen();
  await waitFor(() => told(id).length === 1, 30_000);
  assert.match(told(id)[0]!, /out-apart/);
  await waitFor(() => here.store.latestTurn(id)?.status === 'running');
  mac.latest.end();
  await waitFor(() => here.store.conversation(id)?.status === 'idle');

  await lender.close();
  await startLender();
  spawn('touch', [`${cwd}/restart`]);
  await waitFor(() => told(id).length === 2, 30_000);
  assert.match(told(id)[1]!, /out-restart/);
  await waitFor(() => mac.sessions.some(entry => entry.sent.some(input => input.text.includes('out-restart'))), 10_000);
  await settled();
  assert.equal(told(id).length, 2);
});

test('commands cut by a restart of the Host here are told, once, and not run again; a result kept from before is told once', { timeout: 60_000 }, async () => {
  const { conversationId: id, turnId, session } = await say('编译');
  const first = group(await bash(session, { command: `echo ran >> ${cwd}/count; echo partial; sleep 60; true`, run_in_background: true }));
  await waitFor(() => existsSync(join(cwd, 'count')));
  await over(session, turnId);
  const own = here.port;
  await here.close();
  await waitFor(() => !alive(first));
  await startHere(own);
  await waitFor(() => told(id).length === 1, 30_000);
  assert.match(told(id)[0]!, /被中断，没有重新运行/);
  assert.match(told(id)[0]!, /echo partial/);
  assert.equal(readFileSync(/输出在 (.+?)）/.exec(told(id)[0]!)![1]!, 'utf8'), 'partial\n');
  await settled();
  assert.equal(readFileSync(join(cwd, 'count'), 'utf8'), 'ran\n');

  // Stopped after the message was recorded and before its task was: it runs again.
  await here.close();
  await startHere(own);
  here.store.write(tx => {
    for (const done of tx.read.tasksWithStatus('done')) if (done.kind === 'command') tx.putTask({ ...done, status: 'scheduled', dueAt: 0 });
  });
  here.tasks.start();
  await settled();
  assert.equal(told(id).length, 1);
});

test('stopping a turn ends the commands it began and leaves those of an earlier one; deleting the conversation ends its own and nobody else\'s', { timeout: 30_000 }, async () => {
  const a = await say('一');
  const b = await say('二');
  const stranger = spawn('sleep', ['60'], { detached: true });
  try {
    const long = { command: 'sleep 60; true', run_in_background: true };
    const one = group(await bash(a.session, long)), two = group(await bash(b.session, long));
    await over(a.session, a.turnId);
    const later = await say('三', a.conversationId);
    const begun = group(await bash(later.session, { command: 'sleep 62; true', run_in_background: true }));
    const foreground = bash(later.session, { command: `echo $$ > ${cwd}/pid; sleep 61; true`, timeout: 60_000 });
    await waitFor(() => existsSync(join(cwd, 'pid')));
    await here.service.interrupt(a.conversationId, user);
    assert.ok(alive(one) && !alive(begun));
    await waitFor(() => here.store.turn(later.turnId)?.status === 'interrupted');
    assert.equal(here.store.conversation(a.conversationId)?.continues, 'background');
    await foreground;
    await here.service.delete(a.conversationId);
    await waitFor(() => !alive(one));
    assert.ok(alive(two) && alive(stranger.pid!));
    await waitFor(() => !existsSync(join(directory.path, 'here', 'command-output', a.conversationId)));
    await over(b.session, b.turnId);
    await here.service.update(b.conversationId, { archived: true });
    await waitFor(() => !alive(two));
    assert.ok(alive(stranger.pid!));
  } finally {
    stranger.kill('SIGKILL');
    rmSync(join(cwd, 'pid'), { force: true });
  }
});

const until = (name: string) => `while [ ! -e ${cwd}/${name} ]; do sleep 0.05; done; echo out-${name}`;
const go = (name: string) => execFileSync('touch', [join(cwd, name)]);
const apart = async () => { way.cut(); await waitFor(() => here.machines.find(lender.info.id)?.online === false, 10_000); };
const together = async () => { way.reopen(); assert.ok(await here.machines.ready(lender.info.id, 30_000)); };
const records = (id: string) => here.store.openTasks(id).map(task => task.input as { text?: string; about?: string[] });

// The review of 2026-12-26 found each of the following in the code before it was released.

test('a restart of the lending machine leaves the conversation at work while its command runs, and the turn it cut goes on before the result is told', { timeout: 60_000 }, async () => {
  const own = here.port;
  await here.close();
  await startHere(own, { resumeMs: 800 });
  assert.ok(await here.machines.ready(lender.info.id, 30_000));
  const quiet = await say('一'), cut = await say('二');
  await bash(quiet.session, { command: until('quiet'), run_in_background: true });
  await bash(cut.session, { command: until('cut'), run_in_background: true });
  await over(quiet.session, quiet.turnId);
  await lender.close();
  await startLender();
  await waitFor(() => here.store.turn(cut.turnId)?.status === 'failed', 30_000);
  assert.equal(here.store.conversation(cut.conversationId)?.continues, 'background');
  go('cut');
  await settled();
  assert.equal(here.store.conversation(quiet.conversationId)?.continues, 'background');
  await waitFor(() => told(cut.conversationId).length === 1, 10_000);
  const texts = here.store.conversationItems(cut.conversationId).filter(item => item.kind === 'user').map(item => String(item.data.text));
  assert.match(texts[1]!, /^继续刚才/);
  assert.match(texts[2]!, /out-cut/);
  go('quiet');
  await waitFor(() => told(quiet.conversationId).length === 1, 10_000);
});

test('a result still to be told is dropped when its subagent is stopped or its conversation archived', { timeout: 60_000 }, async () => {
  const top = await say('一');
  const sent = await here.service.send({ requestId: crypto.randomUUID(), from: user, create: { agent: 'claude-code', kind: 'project', cwd, parentId: top.conversationId }, text: '子' });
  const child = { ...sent, session: await waitFor(() => mac.sessions.find(session => session.sent.some(input => input.text === '子'))) };
  for (const [entry, name] of [[top, 'top'], [child, 'child']] as const) {
    await bash(entry.session, { command: until(name), run_in_background: true });
    await over(entry.session, entry.turnId);
  }
  await apart();
  go('top');
  go('child');
  await waitFor(() => [top, child].every(entry => records(entry.conversationId)[0]?.text));
  await here.service.interrupt(child.conversationId, user);
  await here.service.update(top.conversationId, { archived: true });
  await here.service.update(top.conversationId, { archived: false });
  for (const entry of [top, child]) assert.equal(here.store.conversation(entry.conversationId)?.continues ?? null, null);
  await together();
  await settled();
  assert.deepEqual([told(top.conversationId).length, told(child.conversationId).length], [0, 0]);

  // Stopped, then given more to do in the session it still has.
  const again = async (text: string) => (await here.service.send({ requestId: crypto.randomUUID(), from: user, conversationId: child.conversationId, text })).turnId;
  await again('子二');
  const session = await waitFor(() => mac.sessions.find(entry => entry.sent.some(input => input.text === '子二')));
  await here.service.interrupt(child.conversationId, user);
  await waitFor(() => here.store.conversation(child.conversationId)?.status === 'idle');
  const turnId = await again('子三');
  assert.ok(session.sent.some(input => input.text === '子三'));
  await bash(session, { command: until('third'), run_in_background: true });
  await over(session, turnId);
  assert.equal(here.store.conversation(child.conversationId)?.continues, 'background');
  go('third');
  await waitFor(() => told(child.conversationId).length === 1, 10_000);
});

test('a message that could not be handed over and is sent again leaves nothing in the conversation', async () => {
  const { conversationId, turnId, session } = await say('一');
  await over(session, turnId);
  const send = session.send;
  session.send = async () => { throw new Error('断开'); };
  const result = (requestId: string) => here.service.send({ requestId, conversationId, text: '后台命令已结束', from: { kind: 'extension', name: 'automation' }, ext: { automation: { reason: 'command' } }, again: () => true });
  await assert.rejects(result('first'));
  assert.equal(told(conversationId).length, 0);
  assert.equal(here.store.conversation(conversationId)?.status, 'idle');
  assert.equal(here.store.conversation(conversationId)?.continues, 'background');
  here.store.write(tx => tx.putConversation({ ...tx.read.conversation(conversationId)!, queueHeld: true }));
  await assert.rejects(result('held'));
  assert.equal(here.store.conversation(conversationId)?.queueHeld, true);
  session.send = send;
  await result('second');
  assert.equal(told(conversationId).length, 1);
  assert.equal(here.store.conversation(conversationId)?.queueHeld, true, '用户暂停的队列还暂停着');
});

test('a command whose shell ended before what it started is told of at its end, also while the agent works', async () => {
  const { conversationId: id, session } = await say('一');
  await bash(session, { command: `(${until('left')}; echo la""te) & echo up`, run_in_background: true });
  await waitFor(() => told(id).length === 1, 10_000);
  assert.match(told(id)[0]!, /still running in its process group/);
  go('left');
  await waitFor(() => told(id).length === 2, 10_000);
  assert.match(told(id)[1]!, /ended with exit code 0 after/);
  assert.match(told(id)[1]!, /^late$/m, '外层先结束时，留下的进程之后的输出也在');
});

test('a request to look at silent commands, told late, names only those still running', { timeout: 60_000 }, async () => {
  const own = here.port;
  await here.close();
  await startHere(own, { limits: { firstCheckMs: 100 } });
  assert.ok(await here.machines.ready(lender.info.id, 30_000));
  const { conversationId: id, turnId, session } = await say('一');
  await apart();
  const running = here.store.latestTurn(id);
  assert.equal(running?.id, turnId);
  way.reopen();
  await here.machines.ready(lender.info.id, 30_000);
  await bash(session, { command: `sleep 0.3; ${until('silent')}`, run_in_background: true });
  await bash(session, { command: `sleep 0.3; ${until('other')}`, run_in_background: true });
  await apart();
  const before = told(id).length;
  await waitFor(() => records(id).some(record => record.about), 10_000);
  go('silent');
  await waitFor(() => records(id).some(record => record.text?.includes('out-silent')), 10_000);
  await together();
  await waitFor(() => told(id).some(text => text.includes('out-silent')), 10_000);
  await settled();
  const texts = told(id).slice(before).filter(text => text.includes('check-in'));
  assert.ok(texts.length > 0 && texts.every(text => text.includes('/other') && !text.includes('/silent')), '仍在运行的那条照常提醒，不带已经结束的');
});

test('after a Host that was killed, a group that cannot be told to be the command\'s is left alone, and the conversation hears so', { timeout: 60_000 }, async () => {
  const { conversationId: id, turnId, session } = await say('一');
  const noted = group(await bash(session, { command: until('never'), run_in_background: true }));
  await waitFor(() => existsSync(join(directory.path, 'here', 'agent-processes', String(noted))));
  await over(session, turnId);
  const shell = spawn('/bin/sh', ['-c', 'sleep 60 & exit 0'], { detached: true, stdio: 'ignore' });
  await new Promise(resolve => shell.once('exit', resolve));
  try {
    here.store.write(tx => {
      const [task] = tx.read.openTasks(id);
      const { command } = task!.input as { command: { pid: number } };
      tx.putTask({ ...task!, input: { command: { ...command, pid: shell.pid! } } });
    });
    const own = here.port;
    await here.close();
    await startHere(own);
    await waitFor(() => told(id).length === 1, 30_000);
    assert.match(told(id)[0]!, new RegExp(`进程组 ${shell.pid} 里还有进程在运行，不能确定`));
    assert.ok(alive(shell.pid!));
  } finally {
    process.kill(-shell.pid!, 'SIGKILL');
  }
});

test('a result the Host was killed over, before the agent had a session for it, goes once the lending machine is there again', { timeout: 60_000 }, async () => {
  const { conversationId: id, turnId, session } = await say('一');
  await bash(session, { command: until('killed'), run_in_background: true });
  await over(session, turnId);
  go('killed');
  await waitFor(() => told(id).length === 1);
  const turn = here.store.latestTurn(id)!;
  await over(await waitFor(() => mac.sessions.find(entry => entry.sent.length > 1)), turn.id);
  const own = here.port;
  await here.close();
  // As a Host killed while it opened the session leaves it.
  const database = new DatabaseSync(join(directory.path, 'here', 'host.sqlite'));
  const change = (table: string, key: string, value: string, status: string, more: object) => {
    const row = database.prepare(`SELECT data FROM ${table} WHERE ${key} = ?`).get(value) as { data: string };
    database.prepare(`UPDATE ${table} SET status = ?, data = ? WHERE ${key} = ?`).run(status, JSON.stringify({ ...JSON.parse(row.data), status, ...more }), value);
  };
  change('turns', 'id', turn.id, 'running', { threadId: null, completedAt: null });
  const [task] = database.prepare("SELECT id FROM tasks WHERE kind = 'command'").all() as { id: string }[];
  change('tasks', 'id', task!.id, 'running', { result: null });
  database.close();
  way.cut();
  await startHere(own);
  await settled();
  assert.equal(told(id).length, 0);
  assert.equal(here.store.conversation(id)?.continues, 'background');
  const given = () => mac.sessions.flatMap(entry => entry.sent).filter(input => input.text.includes('out-killed')).length;
  const before = given();
  await together();
  await waitFor(() => given() === before + 1, 20_000);
  await settled();
  assert.equal(told(id).length, 1);
});

// Two more readings of the first version by another model, 2026-12-26.

test('a turn stopped while the lending machine is away ends its command in the foreground, which does not go on in the background', { timeout: 60_000 }, async () => {
  const own = here.port;
  await here.close();
  await startHere(own, { limits: { moveAfterMs: 20_000 } });
  assert.ok(await here.machines.ready(lender.info.id, 30_000));
  const { conversationId: id, turnId, session } = await say('一');
  void bash(session, { command: `echo $$ > ${cwd}/front; sleep 60; true` }).catch(() => undefined);
  const pid = Number(await waitFor(() => existsSync(join(cwd, 'front')) && readFileSync(join(cwd, 'front'), 'utf8').trim()));
  await apart();
  const stopping = here.service.interrupt(id, user);
  await waitFor(() => !alive(pid));
  await stopping;
  await waitFor(() => here.store.turn(turnId)?.status === 'interrupted', 20_000);
  assert.equal(here.store.conversation(id)?.continues ?? null, null);
});

test('the same command asked for twice at once in the background runs once', async () => {
  const { session } = await say('一');
  const command = `echo ran >> ${cwd}/twice; sleep 5; true`;
  const answers = await Promise.all([1, 2].map(() => bash(session, { command, run_in_background: true })));
  assert.equal(answers.filter(text => text.startsWith('Not started')).length, 1);
  await settled();
  assert.equal(readFileSync(join(cwd, 'twice'), 'utf8'), 'ran\n');
});

test('a result is sent again when the agent could not start though its machine is there', { timeout: 30_000 }, async () => {
  const { conversationId: id, turnId, session } = await say('一');
  await bash(session, { command: until('start'), run_in_background: true });
  await over(session, turnId);
  const send = session.send;
  let failed = 0;
  session.send = async () => { failed += 1; throw new Error('起不来'); };
  go('start');
  await waitFor(() => failed === 2, 10_000);
  session.send = send;
  await waitFor(() => told(id).length === 1 && here.store.conversation(id)?.status === 'running', 10_000);
  await waitFor(() => session.sent.some(input => input.text.includes('out-start')));
  assert.equal(here.store.conversationTurns(id).filter(turn => turn.status === 'failed').length, 0);
});

// Four more readings of the first version, 2026-12-26.

test('what a command came to goes to another agent without the credentials in it', { timeout: 30_000 }, async () => {
  const { conversationId: id, turnId, session } = await say('一');
  const secret = `sk-${'x'.repeat(24)}`;
  await bash(session, { command: `${until('swap')}; echo key ${secret}`, run_in_background: true });
  await over(session, turnId);
  await here.service.update(id, { agent: 'pi' });
  go('swap');
  const given = await waitFor(() => pi.sessions.flatMap(entry => entry.sent).find(input => input.text.includes('out-swap')));
  assert.match(given.text, /key \[redacted\]/);
  assert.ok(!given.text.includes(secret));
});

test('a result waits for the machine of the agent it goes to: the one changed to, or the one whose turn still runs', { timeout: 60_000 }, async () => {
  const idle = await say('一'), running = await say('二');
  await bash(idle.session, { command: until('idle'), run_in_background: true });
  await bash(running.session, { command: until('running'), run_in_background: true });
  await over(idle.session, idle.turnId);
  await waitFor(async () => (await codex.status()).available);
  await here.service.update(idle.conversationId, { agent: 'codex' });
  await here.service.update(running.conversationId, { agent: 'pi' });
  await apart();
  go('idle');
  go('running');
  await new Promise(resolve => setTimeout(resolve, 6_000));
  // Neither is being tried, nor was: after ten tries that fail it is given up.
  assert.deepEqual([idle, running].map(entry => here.store.openTasks(entry.conversationId).map(task => [task.status, task.checkpoint])), [[['scheduled', null]], [['scheduled', null]]]);
  assert.deepEqual([idle, running].map(entry => here.store.conversationTurns(entry.conversationId).length), [1, 1]);
  await together();
  await waitFor(() => macCodex.sessions.some(entry => entry.sent.some(input => input.text.includes('out-idle'))), 20_000);
  await waitFor(() => running.session.steered.some(input => input.text.includes('out-running')), 20_000);
});

test('going back to before a turn ends its commands before files are put back', async () => {
  const { conversationId: id, turnId, session } = await say('一');
  const pid = group(await bash(session, { command: 'sleep 60; true', run_in_background: true }));
  await over(session, turnId);
  let ended = false;
  await here.service.rewind(id, turnId, user, undefined, async () => { ended = await waitFor(() => !alive(pid), 2_000).then(() => true, () => false); });
  assert.ok(ended);
});

test('a command whose output has nowhere to go does not start, and one whose output cannot be written still ends', { timeout: 30_000 }, async () => {
  const { conversationId: id, session } = await say('一');
  const kept = join(directory.path, 'here', 'command-output');
  rmSync(kept, { recursive: true, force: true });
  writeFileSync(kept, '');
  assert.equal((await tool(session, 'Bash', { command: `touch ${cwd}/started` })).isError, true);
  await settled();
  assert.ok(!existsSync(join(cwd, 'started')));
  rmSync(kept);
  mkdirSync(join(kept, id), { recursive: true });
  chmodSync(join(kept, id), 0o500);
  await bash(session, { command: 'head -c 3000000 /dev/zero | tr "\\0" a; echo; echo out-big', run_in_background: true });
  await waitFor(() => told(id).some(text => /^out-big$/m.test(text)), 5_000);
  assert.match(told(id).at(-1)!, /full output could not be kept/);
});

test('a search stopped at its limit says that what it found is not all', async () => {
  const { session } = await say('一');
  mkdirSync(join(cwd, 'bin'));
  writeFileSync(join(cwd, 'bin', 'rg'), '#!/bin/sh\necho a.txt:1:one\nsleep 5\n', { mode: 0o755 });
  const found = await tool(session, 'Grep', { pattern: 'one' });
  assert.equal(found.isError, true);
  assert.match(found.content[0]!.text, /^a\.txt:1:one\n.*not all/s);
});

test('what a borrowed agent asks for while it is being stopped does not run here', async () => {
  const { conversationId: id, session } = await say('zebra');
  let asked = false;
  session.interrupt = async () => {
    await tool(session, 'Bash', { command: 'touch late' });
    asked = true;
    session.end('interrupted');
  };
  await here.service.interrupt(id, user);
  assert.deepEqual([asked, existsSync(join(cwd, 'late'))], [true, false]);
  // Told, though something there goes on: an earlier turn's work calls again, before any message.
  session.interrupt = async () => { session.end('interrupted'); throw new WorkLeft('still runs'); };
  await say('plum', id);
  await here.service.interrupt(id, user);
  await tool(session, 'Bash', { command: 'touch after' });
  assert.ok(existsSync(join(cwd, 'after')));
  session.interrupt = async () => session.end('interrupted');
  await say('quartz', id);
  await tool(session, 'Bash', { command: 'touch next' });
  assert.ok(existsSync(join(cwd, 'next')), 'the next turn works here again');
});

test('a machine that is away does not keep its conversation from going back', { timeout: 30_000 }, async () => {
  Object.assign(mac, { endWork: async () => undefined });
  const { conversationId: id, turnId, session } = await say('zebra');
  session.end();
  await waitFor(() => here.store.turn(turnId)?.status === 'completed');
  way.cut();
  await waitFor(() => !here.machines.find(lender.info.id)?.online, 10_000);
  let restored = false;
  await here.service.rewind(id, turnId, user, undefined, async () => { restored = true; });
  assert.ok(restored);
});

test('what a borrowed agent starts here as its conversation is archived ends too', { timeout: 30_000 }, async () => {
  let session: FakeSession | undefined;
  let pid = 0;
  Object.assign(mac, { endWork: async () => {
    await tool(session!, 'Bash', { command: 'echo $$ > late.pid; exec sleep 60', run_in_background: true });
    pid = Number(await waitFor(() => existsSync(join(cwd, 'late.pid')) && readFileSync(join(cwd, 'late.pid'), 'utf8').trim()));
  }, listSessions: async () => session ? [{ nativeId: session.nativeId, cwd: session.options.cwd, title: null, updatedAt: null }] : [] });
  const sent = await say('zebra');
  session = sent.session;
  session.end();
  await waitFor(() => here.store.turn(sent.turnId)?.status === 'completed');
  await here.service.update(sent.conversationId, { archived: true });
  assert.ok(pid > 0);
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
});

test('files go back in a conversation only once the task it gave a borrowed agent can start nothing more here', { timeout: 60_000 }, async () => {
  const alive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };
  const run = async (session: FakeSession, name: string) => {
    await tool(session, 'Bash', { command: `echo $$ > ${name}.pid; exec sleep 60`, run_in_background: true });
    const path = join(cwd, `${name}.pid`);
    return Number(await waitFor(() => existsSync(path) && readFileSync(path, 'utf8').trim(), 1_000).catch(() => 0));
  };
  let late = 0;
  Object.assign(macCodex, {
    endWork: async () => { late = await run(macCodex.sessions.at(-1)!, 'late'); },
    listSessions: async () => macCodex.sessions.map(({ nativeId, options }) => ({ nativeId, cwd: options.cwd, title: null, updatedAt: null }))
  });
  const parent = await here.service.send({ requestId: 'p1', from: user, create: { agent: 'pi', kind: 'project', cwd }, text: 'zebra' });
  const main = await waitFor(() => pi.sessions[0]);
  const give = async (from: FakeSession, prompt: string) => {
    const before = macCodex.sessions.length;
    await callTool(from, 'delegate_task', { agent: 'codex', prompt, wait: false });
    const session = await waitFor(() => macCodex.sessions[before]);
    session.end('completed', { nativeTurnId: prompt });
    await waitFor(() => here.store.children(parent.conversationId).every(child => child.status === 'idle'));
    // The task's answer comes to it as a turn of its own.
    await waitFor(() => {
      const last = here.store.latestTurn(parent.conversationId)!;
      if (here.store.runningTurn(parent.conversationId)) from.end();
      return last.from.kind === 'agent' && last.status === 'completed';
    });
    return session;
  };
  await give(main, 'a');
  let then: boolean | undefined;
  await here.service.rewind(parent.conversationId, parent.turnId, user, undefined, async () => { then = await waitFor(() => !alive(late), 1_000).then(() => false, () => true); });
  assert.deepEqual([late > 0, then], [true, false]);

  const again = await here.service.send({ requestId: 'p2', from: user, conversationId: parent.conversationId, text: 'plum' });
  await waitFor(() => here.store.runningTurn(parent.conversationId));
  const away = await give(await waitFor(() => pi.sessions.find(session => session.sent.some(input => input.text === 'plum'))), 'b');
  way.cut();
  await waitFor(() => !here.machines.find(lender.info.id)?.online, 10_000);
  await here.service.rewind(parent.conversationId, again.turnId, user);
  way.reopen();
  assert.ok(await here.machines.ready(lender.info.id, 10_000));
  assert.equal(await run(away, 'back'), 0, 'the session was given up here');
});
