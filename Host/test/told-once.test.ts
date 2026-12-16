import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Host } from '../src/app.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import type { Sender } from '../src/contracts/records.ts';
import { callTool, FakeDriver, temporaryDirectory, testHost, waitFor, type FakeSession } from './helpers.ts';

/// Each message wakes its coordinator, which reads its whole context again: a task done came as
/// three (2026-12-12). What is merged into one must all be in it, and reach it however the turn ends.
test('a task done wakes its coordinator once, with all there is to say, also after a stop or a restart', { timeout: 60_000 }, async t => {
  const directory = temporaryDirectory();
  const agent = new FakeDriver();
  const start = () => testHost(directory.path, [agent], [automation({ afterRestartMs: 0 }), relay()]);
  let host: Host = await start();
  t.after(async () => {
    await host.close();
    directory.remove();
  });
  const cwd = join(directory.path, 'app');
  mkdirSync(cwd);
  const user = { kind: 'user' as const };
  const open = async (text: string) => {
    const { conversationId } = await host.service.send({ requestId: crypto.randomUUID(), from: user, create: { agent: 'fake', kind: 'project', cwd }, text });
    return { id: conversationId, session: agent.latest };
  };
  const call = async (session: FakeSession, name: string, args: Record<string, unknown> = {}) => {
    const result = await callTool(session, name, args);
    assert.equal(result.isError, false, result.text);
    return result.text;
  };
  const say = (session: FakeSession, text: string) => {
    session.emit({ type: 'item', nativeId: crypto.randomUUID(), kind: 'assistant', status: 'completed', data: { text } });
    session.end();
  };
  const status = (id: string) => host.store.conversation(id)?.status;

  const lead = await open('协调');
  const member = await open('成员');
  say(member.session, '好');
  await call(lead.session, 'team_set_role', { role: '协调', coordinator: true });
  await call(lead.session, 'team_set_role', { conversation: member.id, role: '网页' });
  let seen = 0;
  /// What the coordinator got since it was last asked.
  const got = () => host.store.conversationItems(lead.id).filter(item => item.kind === 'user').map(item => String(item.data.text)).slice(1 + seen);
  /// Waits for word, and a little longer for more than one.
  const told = async () => {
    await waitFor(() => got().length > 0);
    await new Promise(resolve => setTimeout(resolve, 100));
    const texts = got();
    seen += texts.length;
    return texts;
  };
  const give = async (release: string) => {
    const before = agent.sessions.reduce((sum, session) => sum + session.sent.length, 0);
    const task = JSON.parse(await call(lead.session, 'team_task_add', { title: `活${release}`, for: '网页', release })) as { id: string };
    await waitFor(() => agent.sessions.reduce((sum, session) => sum + session.sent.length, 0) > before);
    return task.id;
  };
  const done = (id: string, note: string) => call(member.session, 'team_task_update', { id, status: 'done', note });

  // Done, its release with nothing left, words for the user, and the answer: one message.
  const first = await give('一');
  await done(first, '备注甲');
  await call(member.session, 'notify_user', { message: '请用户定配色' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(got(), [], '这一轮还没结束');
  say(member.session, '回答甲');
  const [whole, ...more] = await told();
  assert.deepEqual(more, []);
  for (const part of ['回答甲', '备注甲', '版本 一 的 1 个任务都已完成', '请用户定配色']) assert.ok(whole!.includes(part), part);

  // It goes on in the background: that answer comes now, and the one with the task done once it is.
  const second = await give('二');
  member.session.backgroundWork = true;
  say(member.session, '还在排队');
  assert.deepEqual(await told(), ['还在排队']);
  member.session.backgroundWork = false;
  member.session.emit({ type: 'turnStarted' });
  await waitFor(() => status(member.id) === 'running');
  await done(second, '备注乙');
  say(member.session, '回答乙');
  const later = await told();
  assert.equal(later.length, 1);
  assert.match(later[0]!, /回答乙[^]*备注乙[^]*版本 二/);

  // The release has something to do again by the time the turn ends: nothing is said of it.
  const reopened = await give('乱');
  await done(reopened, '备注');
  await call(lead.session, 'team_task_add', { title: '又一件', release: '乱' });
  say(member.session, '回答');
  const stale = await told();
  assert.equal(stale.length, 1);
  assert.doesNotMatch(stale[0]!, /都已完成/);

  // It has nothing to say to the message: its sender is not woken, waits no more, and learns so as
  // its next turn starts. What is kept to be told goes all the same.
  const line = () => host.store.conversationItems(lead.id).filter(item => item.kind === 'x.relay.sent').at(-1)!;
  say(lead.session, '等着');
  await waitFor(() => status(lead.id) === 'idle');
  await host.service.send({ requestId: 'go', from: user, conversationId: lead.id, text: '告诉它' });
  seen += 1;
  await call(lead.session, 'conversation_send', { to: member.id, text: '以后都用新图标' });
  say(lead.session, '说了');
  await waitFor(() => status(member.id) === 'running');
  assert.equal(host.store.conversation(lead.id)?.continues, 'reply');
  assert.match(await call(member.session, 'nothing_new'), /No answer goes/);
  say(member.session, '知道了');
  await waitFor(() => line().status === 'completed');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(got(), []);
  assert.deepEqual([line().data.awaiting, (line().data.display as { title: string }).title], [false, '已读']);
  assert.notEqual(host.store.conversation(lead.id)?.continues, 'reply');
  await host.service.send({ requestId: 'next', from: user, conversationId: lead.id, text: '下一件' });
  seen += 1;
  assert.match(lead.session.sent.at(-1)!.context.join('\n'), /had nothing to say to it: "网页"/);
  const quiet = await give('静');
  await done(quiet, '备注静');
  await call(member.session, 'nothing_new');
  say(member.session, '好的');
  const kept = await told();
  assert.equal(kept.length, 1);
  assert.match(kept[0]!, /^任务 [^]*备注静[^]*版本 静/);

  // A message that only tells something: the reader's turn goes back to no one.
  await call(lead.session, 'conversation_send', { to: member.id, text: '只是告知', notice: true });
  await waitFor(() => status(member.id) === 'running');
  say(member.session, '明白');
  await waitFor(() => status(member.id) === 'idle');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(got(), []);

  // Stopped by the user: no answer goes, what it had marked done does.
  const third = await give('三');
  await done(third, '备注丙');
  const stopped = host.service.interrupt(member.id, user);
  member.session.end('interrupted');
  await stopped;
  const notice = await told();
  assert.equal(notice.length, 1);
  assert.match(notice[0]!, /备注丙[^]*版本 三/);

  // Cut by a restart: it goes with the answer of the turn that goes on.
  const fourth = await give('四');
  await done(fourth, '备注丁');
  say(lead.session, '等着');
  await host.close();
  const sessions = agent.sessions.length;
  host = await start();
  await waitFor(() => agent.sessions.length > sessions && status(member.id) === 'running');
  assert.deepEqual(got(), []);
  member.session = agent.latest;
  say(member.session, '回答丁');
  const after = await told();
  assert.equal(after.length, 1);
  assert.match(after[0]!, /回答丁[^]*备注丁[^]*版本 四/);

  // The coordinator hands its role over meanwhile: all of it goes to the one that took over, and
  // the old one stays in the archive.
  await waitFor(() => agent.sessions.some(session => session.sent.some(input => input.text === after[0])));
  lead.session = agent.sessions.find(session => session.sent.some(input => input.text === after[0]))!;
  const fifth = await give('五');
  await call(member.session, 'notify_user', { message: '请用户看看' });
  await call(lead.session, 'role_handover', { summary: '接着协调' });
  const heir = host.store.conversations().find(entry => entry.id !== lead.id && entry.title === '协调')!;
  say(lead.session, '交好了');
  await waitFor(() => host.store.conversation(lead.id)?.archivedAt);
  await done(fifth, '备注戊');
  say(member.session, '回答戊');
  const heard = () => host.store.conversationItems(heir.id).filter(item => item.kind === 'user').map(item => String(item.data.text)).slice(1);
  await waitFor(() => heard().length > 0);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(heard().length, 1);
  assert.match(heard()[0]!, /回答戊[^]*请用户看看[^]*备注戊[^]*版本 五/);
  assert.deepEqual(got(), []);
  assert.ok(host.store.conversation(lead.id)?.archivedAt);
  assert.deepEqual(host.store.awaitingItems(lead.id), []);
});

/// 2026-12-13, with the real Pi: a task's answer, and that to a question sent 0.8 seconds after a word
/// that needed none, were both dropped because the agent called nothing_new for the other message.
test('nothing to say to one message drops no answer to another in the same turn, also when a restart cuts it', { timeout: 60_000 }, async t => {
  const directory = temporaryDirectory();
  const agent = new FakeDriver();
  const start = () => testHost(directory.path, [agent], [automation({ afterRestartMs: 0 }), handoff(), relay()]);
  let host: Host = await start();
  t.after(async () => {
    await host.close();
    directory.remove();
  });
  const cwd = join(directory.path, 'app');
  mkdirSync(cwd);
  const open = async (text: string) => {
    const { conversationId } = await host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd }, text });
    return { id: conversationId, session: agent.latest };
  };
  const write = (session: FakeSession, text: string) => session.emit({ type: 'item', nativeId: crypto.randomUUID(), kind: 'assistant', status: 'completed', data: { text } });
  const run = async (session: FakeSession) => {
    const item = { type: 'item' as const, nativeId: crypto.randomUUID(), kind: 'command' as const, data: { command: 'ls' } };
    session.emit({ ...item, status: 'running' });
    await new Promise(resolve => setTimeout(resolve, 5));
    session.emit({ ...item, status: 'completed' });
  };
  const lead = await open('协调');
  const other = await open('另一个');
  const member = await open('成员');
  member.session.end();
  const status = () => host.store.conversation(member.id)?.status;
  const tell = async (from: { session: FakeSession }, text: string) => {
    const result = await callTool(from.session, 'conversation_send', { to: member.id, text });
    assert.equal(result.isError, false, result.text);
    await waitFor(() => status() === 'running');
  };
  const heard = (id: string) => host.store.conversationItems(id).filter(item => item.kind === 'user' && (item.data.from as Sender).kind === 'agent').map(item => String(item.data.text));
  const ended = async () => {
    await waitFor(() => status() === 'idle');
    await new Promise(resolve => setTimeout(resolve, 100));
  };
  /// What the apps say of its last turn: whom it answered (`Turn.answeredTo`).
  const answeredTo = () => host.store.conversationTurns(member.id).at(-1)!.answeredTo?.map(to => to.conversationId);

  // On a task, told something; what the task came to is written before it says it has nothing for that.
  await tell(lead, '算一下');
  await run(member.session);
  await tell(other, '日志改为保留 30 天');
  await run(member.session);
  write(member.session, '一共 49');
  await callTool(member.session, 'nothing_new');
  write(member.session, '没有别的了');
  member.session.end();
  await ended();
  assert.deepEqual(heard(lead.id), ['一共 49\n\n没有别的了']);
  assert.deepEqual(heard(other.id), []);
  assert.deepEqual(answeredTo(), [lead.id]);

  // Told something alone, it answers no one.
  await tell(other, '以后都用浅色');
  write(member.session, '知道了');
  await callTool(member.session, 'nothing_new');
  member.session.end();
  await ended();
  assert.deepEqual([heard(other.id), answeredTo()], [[], []]);

  // Answered at once, and nothing more to say: that it was answered is kept.
  await tell(lead, '好了吗');
  await callTool(member.session, 'conversation_reply', { text: '好了' });
  member.session.end();
  await ended();
  assert.deepEqual([heard(lead.id).slice(1), answeredTo()], [['好了'], [lead.id]]);

  // Asked something while it thinks about a word that needs no answer: it has not read that yet.
  await tell(other, '以后用新图标');
  await tell(lead, '17 乘 23 是多少');
  await callTool(member.session, 'nothing_new');
  write(member.session, '391');
  member.session.end();
  await ended();
  assert.deepEqual(heard(lead.id).slice(2), ['391']);
  assert.deepEqual(heard(other.id), []);
  assert.deepEqual(answeredTo(), [lead.id], '送给后来加入的那个');

  // Cut before it read one: the turn that goes on is told that its answer goes back, and it does.
  await tell(lead, '再算一次');
  await tell(other, '结果也给我');
  member.session.emit({ type: 'messageRead', messageId: member.session.steered.at(-1)!.messageId, read: false });
  const sessions = agent.sessions.length;
  await host.close();
  host = await start();
  await waitFor(() => agent.sessions.length > sessions && agent.sessions.some((session, index) => index >= sessions && session.sent.some(input => /结果也给我/.test(input.context.join('\n')))));
  const again = agent.sessions.slice(sessions).find(session => session.sent.some(input => /结果也给我/.test(input.context.join('\n'))))!;
  assert.match(again.sent[0]!.context.join('\n'), /final answer of this turn goes back to the agents that wait/);
  write(again, '还是 49');
  again.end();
  await waitFor(() => heard(other.id).length > 0 && heard(lead.id).length > 3);
  assert.deepEqual([heard(lead.id).at(-1), heard(other.id)], ['还是 49', ['还是 49']]);
  await waitFor(() => answeredTo()?.length === 2);
});

/// A member sent a second message while it was still on the first in the background, having had nothing
/// to say to that yet: only the second was kept as waiting, and the first showed as waiting for ever.
test('every message work in the background is about stops waiting once that is done, and a compaction takes no note away', { timeout: 60_000 }, async t => {
  const directory = temporaryDirectory();
  const agent = new FakeDriver();
  const host = await testHost(directory.path, [agent], [automation(), relay()]);
  t.after(async () => {
    await host.close();
    directory.remove();
  });
  const cwd = join(directory.path, 'app');
  mkdirSync(cwd);
  const user = { kind: 'user' as const };
  const open = async (text: string) => {
    const { conversationId } = await host.service.send({ requestId: text, from: user, create: { agent: 'fake', kind: 'project', cwd }, text });
    return { id: conversationId, session: agent.latest };
  };
  const lead = await open('协调');
  const member = await open('成员');
  member.session.end();
  const idle = (id: string) => waitFor(() => host.store.conversation(id)?.status !== 'running');
  const write = (text: string) => member.session.emit({ type: 'item', nativeId: crypto.randomUUID(), kind: 'assistant', status: 'completed', data: { text } });
  const tell = async (text: string) => {
    const result = await callTool(lead.session, 'conversation_send', { to: member.id, text });
    assert.equal(result.isError, false, result.text);
    await waitFor(() => host.store.conversation(member.id)?.status === 'running');
  };
  const lines = () => host.store.conversationItems(lead.id).filter(item => item.kind === 'x.relay.sent').map(item => item.status);
  const heard = () => host.store.conversationItems(lead.id).filter(item => item.kind === 'user' && (item.data.from as Sender).kind === 'agent').map(item => String(item.data.text));

  for (const ownTurn of [true, false]) {
    const before = lines().length, told = heard().length;
    member.session.backgroundWork = true;
    await tell('构建一下');
    await callTool(member.session, 'nothing_new');
    member.session.end();
    await idle(member.id);
    await tell('再加一个日志');
    write('在构建');
    member.session.end();
    await waitFor(() => heard().length === told + 1);
    assert.equal(lines()[before], 'running', '第一条还在等');
    if (ownTurn) {
      member.session.backgroundWork = false;
      member.session.emit({ type: 'turnStarted' });
      await waitFor(() => host.store.conversation(member.id)?.status === 'running');
      write('构建好了');
      member.session.end();
    } else {
      // It hears of it within a turn of the user's, and begins none of its own.
      await host.service.send({ requestId: 'aside', from: user, conversationId: member.id, text: '顺便问一句' });
      await waitFor(() => member.session.sent.at(-1)?.text === '顺便问一句');
      member.session.backgroundWork = false;
      member.session.end();
      await idle(member.id);
      member.session.emit({ type: 'ended', error: null });
    }
    await waitFor(() => heard().length > told + 1);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(lines().slice(before), ['completed', 'completed']);
    assert.equal(heard().length, told + 2, '只送一次');
  }

  // It had nothing to say; the sender is compacted before it works again, and is still told.
  await tell('以后用新图标');
  member.session = await waitFor(() => agent.sessions.find(session => session.sent.at(-1)?.text === '以后用新图标'));
  await callTool(member.session, 'nothing_new');
  member.session.end();
  await idle(member.id);
  lead.session.end();
  await idle(lead.id);
  const go = async (text: string) => {
    await host.service.send({ requestId: text, from: user, conversationId: lead.id, text });
    await waitFor(() => lead.session.sent.at(-1)?.text === text);
    lead.session.end();
    await idle(lead.id);
    return lead.session.sent.at(-1)!.context.join('\n');
  };
  await go('/compact');
  assert.match(await go('下一件'), /had nothing to say to it/);
  assert.doesNotMatch(await go('再下一件'), /had nothing to say to it/);
});

/// What its agent wrote for the user went to another conversation and woke it: one whose message
/// the agent refused while it ran, or whose message it had nothing for before the user wrote.
test('a turn\'s answer goes to no conversation whose message was refused, or that it had nothing for before the user wrote', { timeout: 30_000 }, async t => {
  const directory = temporaryDirectory();
  const agent = new FakeDriver();
  const host = await testHost(directory.path, [agent], [automation(), relay()]);
  t.after(async () => {
    await host.close();
    directory.remove();
  });
  const cwd = join(directory.path, 'app');
  mkdirSync(cwd);
  const open = async (text: string) => {
    const { conversationId } = await host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd }, text });
    return { id: conversationId, session: agent.latest };
  };
  const lead = await open('协调');
  const member = await open('成员');
  member.session.end();
  const status = () => host.store.conversation(member.id)?.status;
  const heard = () => host.store.conversationItems(lead.id).filter(item => item.kind === 'user' && (item.data.from as Sender).kind === 'agent').map(item => String(item.data.text));
  const finish = async (text: string) => {
    member.session.emit({ type: 'item', nativeId: crypto.randomUUID(), kind: 'assistant', status: 'completed', data: { text } });
    member.session.end();
    await waitFor(() => status() === 'idle');
    await new Promise(resolve => setTimeout(resolve, 100));
  };

  await host.service.send({ requestId: crypto.randomUUID(), conversationId: member.id, from: { kind: 'user' }, text: '甲乙' });
  await waitFor(() => status() === 'running');
  const steer = member.session.steer;
  member.session.steer = async () => { throw new Error('refused'); };
  assert.equal((await callTool(lead.session, 'conversation_send', { to: member.id, text: '丙丁' })).isError, true);
  member.session.steer = steer;
  await finish('给用户的回答一');
  assert.deepEqual(heard(), []);

  assert.equal((await callTool(lead.session, 'conversation_send', { to: member.id, text: '戊己' })).isError, false);
  await waitFor(() => status() === 'running');
  await host.service.send({ requestId: crypto.randomUUID(), conversationId: member.id, from: { kind: 'user' }, text: '庚辛' });
  const step = { type: 'item' as const, nativeId: crypto.randomUUID(), kind: 'command' as const, data: { command: 'ls' } };
  member.session.emit({ ...step, status: 'running' });
  await new Promise(resolve => setTimeout(resolve, 5));
  member.session.emit({ ...step, status: 'completed' });
  assert.equal((await callTool(member.session, 'nothing_new')).isError, false);
  await finish('给用户的回答二');
  assert.deepEqual(heard(), []);
});
