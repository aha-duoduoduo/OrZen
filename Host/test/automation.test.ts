import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { callTool, connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

const CONTINUE = '继续刚才被中断的工作。';
let directory: ReturnType<typeof temporaryDirectory>;
let driver: FakeDriver;
let host: Host;

const start = () => testHost(directory.path, [driver], [automation({ afterResetMs: 0, afterRestartMs: 0 })]);

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = new FakeDriver();
  host = await start();
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const startChat = () => host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '长任务' });

test('a turn that hit a usage limit continues once the limit resets', async () => {
  const sent = await startChat();
  const resetAt = new Date(Date.now() + 150).toISOString();
  driver.latest.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt } });
  const [task] = host.store.openTasks(sent.conversationId);
  assert.equal(task?.label, '额度重置后继续');
  assert.equal(task?.dueAt, Date.parse(resetAt));
  assert.equal(driver.latest.sent.length, 1);
  await waitFor(() => driver.latest.sent.length === 2);
  assert.equal(driver.latest.sent[1]?.text, CONTINUE);
  const continued = host.store.latestTurn(sent.conversationId)!;
  assert.deepEqual(continued.from, { kind: 'extension', name: 'automation' });
  assert.deepEqual(continued.ext.automation, { reason: 'usage_limit' });
  assert.equal(continued.continuesTurn, sent.turnId);
});

test('nothing is scheduled for a reset time that had already passed, or when continuing is off', async () => {
  const first = await startChat();
  driver.latest.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: new Date(Date.now() - 1000).toISOString() } });
  assert.deepEqual(host.store.openTasks(first.conversationId), []);
  const client = await connect(host.port);
  await client.call('extensions.configure', { name: 'automation', values: { resumeOnLimit: false } });
  const second = await startChat();
  driver.latest.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: new Date(Date.now() + 60_000).toISOString() } });
  assert.deepEqual(host.store.openTasks(second.conversationId), []);
  client.socket.close();
});

test('a continuation is skipped when someone sent a message in the meantime', async () => {
  const sent = await startChat();
  driver.latest.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: new Date(Date.now() + 200).toISOString() } });
  const [task] = host.store.openTasks(sent.conversationId);
  await host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, conversationId: sent.conversationId, text: '我自己来' });
  driver.latest.end();
  await waitFor(() => host.store.task(task!.id)?.status === 'done', 2_000);
  assert.deepEqual(host.store.task(task!.id)?.result, { skipped: '之后已有新的消息' });
  assert.equal(driver.latest.sent.at(-1)?.text, '我自己来');
});

test('a turn a restart interrupted continues after the restart, three times in a row at most', async () => {
  const sent = await startChat();
  let cut = sent.turnId;
  for (const chain of [1, 2, 3]) {
    await host.close();
    host = await start();
    await waitFor(() => host.store.latestTurn(sent.conversationId)?.id !== cut);
    const continued = host.store.latestTurn(sent.conversationId)!;
    assert.equal(driver.latest.sent.at(-1)?.text, CONTINUE);
    assert.deepEqual(continued.ext.automation, { reason: 'host_restart', chain });
    assert.equal(continued.continuesTurn, cut);
    cut = continued.id;
  }
  assert.equal(driver.latest.options.nativeId, driver.sessions[0]?.nativeId);
  await host.close();
  host = await start();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(host.store.latestTurn(sent.conversationId)?.id, cut);
  assert.equal(host.store.turn(cut)?.failure?.class, 'host_restart');
});

test('a turn that stood waiting for the user when the Host restarted is left for them', async () => {
  const sent = await startChat();
  driver.latest.emit({
    type: 'request', nativeId: 'r1', respond: () => {},
    data: { request: 'permission', action: 'command', tool: 'Bash', input: {}, canAllowForSession: false }
  });
  await host.close();
  host = await start();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(host.store.latestTurn(sent.conversationId)?.id, sent.turnId);
  assert.deepEqual(host.store.openTasks(sent.conversationId), []);
});

test('messages queued behind a turn a restart cut wait for its continuation, then go on', async () => {
  const sent = await startChat();
  const queued = await host.service.send({
    requestId: crypto.randomUUID(), from: { kind: 'user' }, conversationId: sent.conversationId, text: '然后做这个', delivery: 'queue'
  });
  await host.close();
  host = await start();
  await waitFor(() => driver.latest.sent.some(input => input.text === CONTINUE));
  assert.equal(host.store.turn(queued.turnId)?.status, 'queued');
  driver.latest.end();
  await waitFor(() => driver.latest.sent.at(-1)?.text === '然后做这个');
  assert.equal(host.store.turn(queued.turnId)?.status, 'running');
});

test('work an agent went on with in the background is named to it when a restart cuts it', async () => {
  const sent = await startChat();
  driver.latest.emit({ type: 'item', nativeId: 'task-1', kind: 'subagent', status: 'running', data: { description: '跑完整测试', background: true } });
  driver.latest.end();
  await host.close();
  host = await start();
  await waitFor(() => host.store.latestTurn(sent.conversationId)?.id !== sent.turnId);
  const woken = host.store.latestTurn(sent.conversationId)!;
  assert.deepEqual(woken.ext.automation, { reason: 'background' });
  assert.equal(woken.continuesTurn, sent.turnId);
  await waitFor(() => driver.latest.sent.at(-1)?.text !== '长任务');
  assert.match(driver.latest.sent.at(-1)?.text ?? '', /后台运行的这些工作被中断了[\s\S]*- 跑完整测试/);
});

test('a message goes out on a schedule, in a loop until its count runs out, and agents schedule follow-ups', async () => {
  const sent = await startChat();
  driver.latest.end();
  const client = await connect(host.port);
  // Set for later and brought forward once listed, so a slow machine cannot finish it first.
  const loop = await client.call('automation.schedule', {
    conversationId: sent.conversationId, text: '检查一下构建', everyMinutes: 0.002, times: 2, at: new Date(Date.now() + 3_600_000).toISOString()
  });
  assert.equal(loop.label, '循环消息');
  assert.equal((await client.call('automation.schedules', { conversationId: sent.conversationId })).length, 1);
  host.store.write(tx => tx.putTask({ ...host.store.task(loop.id)!, dueAt: Date.now() }));
  host.tasks.schedule({ kind: 'x.none', dueAt: Date.now() + 3_600_000 });
  await waitFor(() => driver.latest.sent.length === 2);
  driver.latest.end();
  await waitFor(() => driver.latest.sent.length === 3);
  driver.latest.end();
  await waitFor(() => host.store.task(loop.id)?.status === 'done');
  assert.deepEqual(driver.latest.sent.slice(1).map(input => input.text), ['检查一下构建', '检查一下构建']);
  assert.deepEqual(host.store.latestTurn(sent.conversationId)?.from, { kind: 'extension', name: 'automation' });

  const created = await client.call('automation.schedule', { create: { agent: 'fake', kind: 'chat' }, text: '早安简报', at: new Date(Date.now() + 50).toISOString() });
  await waitFor(() => host.store.task(created.id)?.status === 'done');
  const briefing = host.store.conversations().find(conversation => conversation.title === '早安简报');
  assert.ok(briefing);

  const later = await client.call('automation.schedule', { conversationId: sent.conversationId, text: '明天再说', at: new Date(Date.now() + 3_600_000).toISOString() });
  await client.call('automation.unschedule', { id: later.id });
  assert.equal(host.store.task(later.id)?.status, 'cancelled');
  assert.deepEqual(host.store.state('automation', '', 'schedules'), [], '发完与取消的都不再留在列表里');

  assert.equal((await callTool(driver.sessions[0]!, 'schedule_followup', { minutes: 0, text: 'x' })).isError, true);
  const followUp = await callTool(driver.sessions[0]!, 'schedule_followup', { minutes: 10, text: '看看部署好了没有' });
  assert.match(followUp.text, /Scheduled \S+ for .*schedule_cancel/);
  const pending = await client.call('automation.schedules', { conversationId: sent.conversationId });
  assert.deepEqual(pending.map((task: { label: string }) => task.label), ['稍后继续']);
  const turn = async (work?: () => Promise<unknown>) => {
    await host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, conversationId: sent.conversationId, text: '先这样' });
    await waitFor(() => host.store.conversation(sent.conversationId)?.status === 'running');
    await work?.();
    driver.sessions[0]!.end();
    await waitFor(() => host.store.conversation(sent.conversationId)?.status === 'idle');
    return host.store.conversation(sent.conversationId)?.continues;
  };
  // A follow-up still to come does not hold back the turns after the one that set it.
  assert.equal(await turn(), null);
  const again = () => callTool(driver.sessions[0]!, 'schedule_followup', { minutes: 10, text: '再看一次' });
  assert.equal(await turn(again), 'follow_up');
  const [first, second] = await client.call('automation.schedules', { conversationId: sent.conversationId });
  await client.call('automation.unschedule', { id: second.id });
  assert.equal(host.store.conversation(sent.conversationId)?.continues, null);
  await client.call('automation.unschedule', { id: first.id });
  client.socket.close();
});

/// Makes the conversation's follow-ups due now, in the order the agent set them for, and the task
/// runner look at them.
function dueNow(conversationId: string) {
  const followUps = host.store.openTasks(conversationId).filter(entry => entry.followUp);
  const early = Math.max(...followUps.map(task => task.dueAt)) - Date.now();
  for (const task of followUps) host.store.write(tx => tx.putTask({ ...task, dueAt: task.dueAt - early }));
  host.tasks.schedule({ kind: 'x.none', dueAt: Date.now() + 3_600_000 });
}

test('follow-ups due while the agent works wait for its turn to end, and come together in one message', async () => {
  await host.close();
  host = await testHost(directory.path, [driver], [automation({ afterResetMs: 0, afterRestartMs: 0, followUpRecheckMs: 30 })]);
  const sent = await startChat();
  const session = driver.latest;
  await callTool(session, 'schedule_followup', { minutes: 3, text: '看看测试跑完没有' });
  await callTool(session, 'schedule_followup', { minutes: 5, text: '再看一次日志' });
  dueNow(sent.conversationId);
  // Each came due, found the agent working, and waits.
  await waitFor(() => host.store.openTasks(sent.conversationId).filter(entry => entry.followUp && entry.checkpoint).length === 2);
  assert.equal(host.store.conversationTurns(sent.conversationId).length, 1, 'nothing queues behind the running turn');
  session.end();
  await waitFor(() => session.sent.length === 2);
  assert.equal(session.sent[1]!.text, '你约的提醒到时间时你还在工作，现在一并送达：\n- 看看测试跑完没有\n- 再看一次日志');
  await waitFor(() => !host.store.openTasks(sent.conversationId).some(entry => entry.followUp));
  assert.equal(host.store.conversationTurns(sent.conversationId).length, 2, 'one message for both');
});

test('a follow-up due while the agent is free comes as it was written', async () => {
  const sent = await startChat();
  const session = driver.latest;
  await callTool(session, 'schedule_followup', { minutes: 3, text: '看看部署' });
  session.end();
  await waitFor(() => host.store.conversation(sent.conversationId)?.status === 'idle');
  dueNow(sent.conversationId);
  await waitFor(() => session.sent.length === 2);
  assert.equal(session.sent[1]!.text, '看看部署');
});

test('a follow-up that finds nothing new ends quietly, marked so; one no longer needed is cancelled by its id', async () => {
  await host.close();
  host = await testHost(directory.path, [driver], [automation({ afterResetMs: 0, afterRestartMs: 0, followUpRecheckMs: 30 })]);
  const sent = await startChat();
  const session = driver.latest;
  const conversation = () => host.store.conversation(sent.conversationId)!;
  assert.equal((await callTool(session, 'nothing_new')).isError, true, '用户发起的一轮不能用');
  const first = await callTool(session, 'schedule_followup', { minutes: 3, text: '看看部署' });
  const second = await callTool(session, 'schedule_followup', { minutes: 30, text: '再看一次' });
  const id = /Scheduled (\S+) for/.exec(second.text)![1]!;
  assert.match((await callTool(session, 'schedule_list')).text, new RegExp(`${id}: follow-up, next .*"再看一次"`));
  assert.match((await callTool(session, 'schedule_cancel', { id })).text, /Stopped/);
  assert.equal(host.store.task(id)?.status, 'cancelled');
  session.end();
  await waitFor(() => conversation().status === 'idle');
  await host.service.update(sent.conversationId, { read: true });

  dueNow(sent.conversationId);
  await waitFor(() => conversation().status === 'running' && session.sent.length === 2);
  assert.match(session.sent[1]!.context.join('\n'), /call nothing_new.*not notified when this turn ends/);
  assert.equal(host.store.latestTurn(sent.conversationId)?.quiet, true, '定时核对的一轮本来就安静');
  assert.match((await callTool(session, 'nothing_new')).text, /folds/);
  const turn = host.store.latestTurn(sent.conversationId)!;
  assert.equal(turn.quiet, true);
  assert.deepEqual(turn.ext.automation, { reason: 'scheduled', schedule: /Scheduled (\S+) for/.exec(first.text)![1], nothingNew: true });
  session.end();
  await waitFor(() => conversation().status === 'idle');
  assert.equal(conversation().lastTurnQuiet, true, '不推送');
  assert.ok(conversation().readAt! >= conversation().activityAt, '不算未读');
  assert.deepEqual(host.store.openTasks(sent.conversationId).filter(entry => entry.followUp), [], '取消的那个不再来');

  // One the user wrote into is theirs: they get an answer.
  await callTool(session, 'schedule_followup', { minutes: 3, text: '第三次' });
  dueNow(sent.conversationId);
  await waitFor(() => conversation().status === 'running' && session.sent.length === 3);
  await host.service.send({ requestId: 'typed', from: { kind: 'user' }, conversationId: sent.conversationId, text: '顺便说一句' });
  await waitFor(() => session.steered.length === 1);
  assert.equal((await callTool(session, 'nothing_new')).isError, true);
  session.end();
});

test('stopping a turn cancels the follow-ups its agent set', async () => {
  const sent = await startChat();
  await callTool(driver.latest, 'schedule_followup', { minutes: 3, text: '过会儿再看' });
  await host.service.interrupt(sent.conversationId, { kind: 'user' });
  await waitFor(() => host.store.conversation(sent.conversationId)?.status === 'idle');
  assert.deepEqual(host.store.openTasks(sent.conversationId).filter(entry => entry.followUp), []);
});

test('an agent schedules its own runs: idle in between, a quiet turn at each time, kept over a restart, gone when cancelled', async () => {
  const sent = await startChat();
  const session = driver.latest;
  session.end();
  await waitFor(() => host.store.conversation(sent.conversationId)?.status === 'idle');
  await host.service.update(sent.conversationId, { read: true });
  const conversation = () => host.store.conversation(sent.conversationId)!;

  assert.equal((await callTool(session, 'schedule_add', { text: 'x' })).isError, true, '没有时间');
  assert.equal((await callTool(session, 'schedule_add', { text: 'x', times: ['25:00'] })).isError, true);
  assert.equal((await callTool(session, 'schedule_add', { text: 'x', everyMinutes: 1, days: [8] })).isError, true);
  const twice = await callTool(session, 'schedule_add', { text: '跑审计', times: ['20:00', '8:00'], days: [1, 2, 3, 4, 5] });
  assert.match(twice.text, /daily at 08:00, 20:00 on Mon, Tue, Wed, Thu, Fri/);
  const loop = await callTool(session, 'schedule_add', { text: '看一眼日志', everyMinutes: 1, start: new Date(Date.now() + 120_000).toISOString() });
  const id = /Scheduled (\S+):/.exec(loop.text)![1]!;
  assert.match((await callTool(session, 'schedule_list')).text, new RegExp(`${id}: every 1 minutes, next .*"看一眼日志"`));
  // Waiting for its time is no work going on: the list shows it idle, as it is.
  assert.equal(conversation().status, 'idle');
  assert.equal(conversation().continues, null);

  // Its time comes: a scheduled message starts a turn, which ends quietly.
  const task = host.store.task(id)!;
  host.store.write(tx => tx.putTask({ ...task, dueAt: Date.now() }));
  host.tasks.schedule({ kind: 'x.none', dueAt: Date.now() + 3_600_000 });
  await waitFor(() => conversation().status === 'running' && session.sent.at(-1)?.text === '看一眼日志');
  assert.deepEqual(host.store.latestTurn(sent.conversationId)?.from, { kind: 'extension', name: 'automation' });
  session.end();
  await waitFor(() => conversation().status === 'idle');
  assert.equal(conversation().lastTurnQuiet, true);
  assert.ok(conversation().readAt! >= conversation().activityAt, '安静地结束，不算未读');
  assert.equal(conversation().continues, null);
  const next = await waitFor(() => host.store.task(id)?.status === 'scheduled' && host.store.task(id)!.dueAt > Date.now() && host.store.task(id));
  assert.ok(next.dueAt - Date.now() <= 60_000, '一分钟后再来');

  // The Host restarts: the schedule is still there.
  await host.close();
  host = await start();
  assert.equal(host.store.task(id)?.status, 'scheduled');
  await host.service.send({ requestId: 'again', from: { kind: 'user' }, conversationId: sent.conversationId, text: '还在吗' });
  const reopened = driver.latest;
  assert.match((await callTool(reopened, 'schedule_list')).text, new RegExp(id));
  assert.match((await callTool(reopened, 'schedule_cancel', { id })).text, /Stopped/);
  assert.equal(host.store.task(id)?.status, 'cancelled');
  assert.equal((await callTool(reopened, 'schedule_cancel', { id })).isError, true);
  reopened.end();
});
