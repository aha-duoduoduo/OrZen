import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { Conversation } from '../src/contracts/records.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { webhooks } from '../src/extensions/webhooks/index.ts';
import { answeredRegistration, callTool, FakeDriver, followingPhone, PHONE_KEY, temporaryDirectory, testHost, unsealed, waitFor } from './helpers.ts';

// What another conversation started tells the user nothing unless its agent says so, and a
// conversation waiting for another's answer goes on until it comes.

let directory: ReturnType<typeof temporaryDirectory>;
let claude: FakeDriver;
let host: Host;
let receiver: Server;
let events: { type: string; conversation?: { id: string; notifications: string | null }; turn?: { quiet: boolean; alert: boolean }; sealed?: Record<string, { notice: string }> }[];

beforeEach(async () => {
  directory = temporaryDirectory();
  events = [];
  receiver = createServer((request, response) => {
    if (answeredRegistration(request, response)) return;
    let body = '';
    request.setEncoding('utf8').on('data', chunk => { body += chunk; }).on('end', () => {
      events.push(JSON.parse(body));
      response.writeHead(200).end();
    });
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  const address = receiver.address();
  claude = new FakeDriver('claude');
  host = await testHost(directory.path, [claude], [relay(), webhooks({ retryDelaysMs: [20], attentionDelayMs: 30, service: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}` })]);
  await followingPhone(host);
});

afterEach(async () => {
  await host.close();
  receiver.close();
  directory.remove();
});

const open = async (name: string) => {
  const cwd = `${directory.path}/${name}`;
  mkdirSync(cwd, { recursive: true });
  const sent = await host.service.send({ requestId: name, from: { kind: 'user' }, create: { agent: 'claude', kind: 'project', cwd }, text: `${name} 的工作` });
  const session = claude.latest;
  return { id: sent.conversationId, session };
};
const record = (id: string): Conversation => host.store.conversation(id)!;
const unread = (id: string) => { const c = record(id); return c.readAt === null || c.readAt < c.activityAt; };
const ended = (id: string) => events.filter(event => event.type === 'turn.ended' && event.conversation?.id === id);
const told = (id: string, event = ended(id).at(-1)!) => unsealed(event.sealed![PHONE_KEY]!.notice, ['notice', host.info.id, id, 'turn.ended', ''])?.body;
const read = (id: string) => host.service.update(id, { read: true });

test('a turn another conversation started is not news, unless its agent says so; the sender goes on until the answer comes', async () => {
  const lead = await open('协调');
  const member = await open('成员');
  member.session.end();
  await waitFor(() => ended(member.id).length === 1);
  assert.equal(ended(member.id)[0]!.turn!.quiet, false, '用户发起的一轮照常通知');
  assert.ok(unread(member.id));
  await read(member.id);

  assert.equal((await callTool(lead.session, 'conversation_send', { to: member.id, text: '请做任务' })).isError, false);
  const work = claude.latest;
  assert.match(work.sent.at(-1)?.context.join('\n') ?? '', /not notified when this turn ends/);
  lead.session.end();
  await waitFor(() => record(lead.id).status === 'idle');
  assert.equal(record(lead.id).continues, 'reply', '等回话时在后台继续');
  const asked = await waitFor(() => ended(lead.id)[0]) as { turn?: { quiet: boolean }; conversation?: { continues?: string | null } };
  assert.deepEqual([asked.turn!.quiet, asked.conversation!.continues], [false, 'reply']);

  work.emit({ type: 'item', nativeId: 'a', kind: 'assistant', status: 'completed', data: { text: '收到，做完了' } });
  work.end();
  await waitFor(() => record(member.id).status === 'idle' && ended(member.id).length === 2);
  assert.equal(ended(member.id)[1]!.turn!.quiet, true);
  assert.equal(record(member.id).lastTurnQuiet, true);
  assert.equal(unread(member.id), false, '已读的对话不因别的对话发起的一轮变成未读');

  await waitFor(() => record(lead.id).status === 'running' && lead.session.sent.some(input => input.text.includes('收到，做完了')));
  lead.session.end();
  await waitFor(() => record(lead.id).status === 'idle' && ended(lead.id).length === 2);
  assert.equal(record(lead.id).continues ?? null, null);
  assert.equal(ended(lead.id)[1]!.turn!.quiet, true);
  assert.ok(unread(lead.id), '用户发起的那一轮还没读，仍是未读');

  await read(member.id);
  assert.equal((await callTool(lead.session, 'conversation_send', { to: member.id, text: '再做一件' })).isError, false);
  const second = claude.latest;
  const forUser = '两版设计稿都好了，等你选一版。\n\nA 更紧凑，B 更舒展，各有截图。';
  assert.match(await callTool(second, 'notify_user', { message: forUser }).then(result => result.text), /will be notified/);
  second.end();
  await waitFor(() => ended(member.id).length === 3);
  assert.deepEqual(ended(member.id)[2]!.turn, { ...ended(member.id)[2]!.turn, quiet: false, alert: true });
  assert.equal(told(member.id), '两版设计稿都好了，等你选一版。\nA 更紧凑，B 更舒展，各有截图。', '写给用户的话整段带上');
  assert.equal(record(member.id).lastTurnAlert, forUser);
  assert.ok(unread(member.id));
  assert.match((await callTool(member.session, 'notify_user', { message: 'x' })).text, /No turn|anyway/);
});

test('a fork made while its source waits for an answer does not wait for it: the answer comes back to the source only', async () => {
  const lead = await open('甲乙');
  const member = await open('丙丁');
  member.session.end();
  await waitFor(() => record(member.id).status === 'idle');
  assert.equal((await callTool(lead.session, 'conversation_send', { to: member.id, text: '戊己' })).isError, false);
  const work = claude.latest;
  lead.session.end();
  await waitFor(() => record(lead.id).continues === 'reply');

  const fork = await host.service.fork(lead.id, host.store.conversationTurns(lead.id).at(-1)!.id, '庚辛');
  const copy = host.store.recentItems(fork.id, 50).find(item => item.kind === 'x.relay.sent')!;
  assert.equal(copy.status, 'interrupted');
  assert.equal(copy.data.awaiting, undefined);
  assert.equal((copy.data.display as { status: string }).status, 'info');
  assert.deepEqual(host.store.awaitingItems(fork.id), []);
  await host.service.send({ requestId: 'fork-turn', from: { kind: 'user' }, conversationId: fork.id, text: '壬癸' });
  await waitFor(() => record(fork.id).status === 'running');
  claude.latest.end();
  await waitFor(() => record(fork.id).status === 'idle');
  assert.equal(record(fork.id).continues ?? null, null);

  work.emit({ type: 'item', nativeId: 'a', kind: 'assistant', status: 'completed', data: { text: '子丑' } });
  work.end();
  await waitFor(() => record(lead.id).status === 'running' && lead.session.sent.some(input => input.text.includes('子丑')));
  lead.session.end();
  await waitFor(() => record(lead.id).status === 'idle' && record(lead.id).continues == null);
  assert.equal(host.store.conversationTurns(fork.id).length, 2, '回答只回到原对话');

  host.store.write(tx => {
    tx.putItem({ ...copy, status: 'running', completedAt: null, data: { ...copy.data, awaiting: true, display: { ...copy.data.display as object, status: 'running' } } });
    tx.putConversation({ ...record(fork.id), continues: 'reply' });
  });
  host.service.recover();
  assert.equal(record(fork.id).continues ?? null, null);
  assert.equal(host.store.item(copy.id)!.status, 'interrupted');
  assert.equal((host.store.item(copy.id)!.data.display as { status: string }).status, 'info');
});

test('once the user writes into a turn another conversation started, it is theirs: told as it ends, the agent told so, and the sender still answered', async () => {
  const sender = await open('甲');
  const other = await open('乙');
  other.session.end();
  await waitFor(() => ended(other.id).length === 1);
  await read(other.id);
  assert.equal((await callTool(sender.session, 'conversation_send', { to: other.id, text: '丙丁' })).isError, false);
  const work = claude.latest;
  sender.session.end();
  await waitFor(() => record(sender.id).status === 'idle');
  await waitFor(() => record(other.id).status === 'running');
  await host.service.send({ requestId: 'joined', conversationId: other.id, from: { kind: 'user' }, text: '戊己' });
  assert.match(work.steered.at(-1)?.context?.join('\n') ?? '', /The user wrote this into a turn they did not start/);
  work.emit({ type: 'item', nativeId: 'a', kind: 'assistant', status: 'completed', data: { text: '庚辛' } });
  work.end();
  await waitFor(() => record(other.id).status === 'idle' && ended(other.id).length === 2);
  assert.equal(ended(other.id)[1]!.turn!.quiet, false, '用户加了话的一轮照常通知');
  assert.ok(unread(other.id));
  await waitFor(() => sender.session.sent.some(input => input.text.includes('庚辛')));
});

test('what the agent told the user before they wrote back stays before their message, and the end is told by its answer', async () => {
  const sender = await open('甲');
  const other = await open('乙');
  other.session.end();
  await waitFor(() => ended(other.id).length === 1);
  await callTool(sender.session, 'conversation_send', { to: other.id, text: '丙丁' });
  const work = claude.latest;
  await waitFor(() => record(other.id).status === 'running');
  assert.match((await callTool(work, 'notify_user', { message: '请你说三句话。' })).text, /will be notified/);
  await host.service.send({ requestId: 'back', conversationId: other.id, from: { kind: 'user' }, text: '说完了' });
  const refused = await callTool(work, 'notify_user', { message: '听到了。' });
  assert.ok(refused.isError);
  work.emit({ type: 'item', nativeId: 'a', kind: 'assistant', status: 'completed', data: { text: '三句都听到了。' } });
  work.end();
  await waitFor(() => record(other.id).status === 'idle' && ended(other.id).length === 2);
  assert.equal(ended(other.id)[1]!.turn!.alert, false, '通知说的是回答，不是用户已经回过的话');
  assert.equal(record(other.id).lastTurnAlert, undefined);
  assert.equal(record(other.id).preview, '三句都听到了。');
  const turn = host.store.conversationTurns(other.id).at(-1)!;
  const back = host.store.turnItems(turn.id, 'user').find(item => item.data.text === '说完了')!;
  assert.equal(turn.alert, '请你说三句话。');
  assert.equal(turn.alertBefore, back.position);
});

test('waiting ends when the other conversation is stopped without answering, or is archived', async () => {
  const lead = await open('协调');
  const member = await open('成员');
  member.session.end();
  await waitFor(() => record(member.id).status === 'idle');

  await callTool(lead.session, 'conversation_send', { to: member.id, text: '做一件' });
  lead.session.end();
  await waitFor(() => record(lead.id).continues === 'reply');
  await host.service.interrupt(member.id, { kind: 'user' });
  await waitFor(() => record(lead.id).continues == null);

  member.session.canSteer = false;
  await host.service.send({ requestId: 'busy', from: { kind: 'user' }, conversationId: member.id, text: '先忙这个' });
  await host.service.send({ requestId: 'again', from: { kind: 'user' }, conversationId: lead.id, text: '再派一件' });
  await waitFor(() => record(lead.id).status === 'running');
  assert.equal((await callTool(lead.session, 'conversation_send', { to: member.id, text: '排队的' })).isError, false);
  lead.session.end();
  await waitFor(() => record(lead.id).continues === 'reply');
  await host.service.interrupt(member.id, { kind: 'user' });
  await waitFor(() => record(member.id).status === 'idle' && record(member.id).queueHeld);
  assert.equal(record(lead.id).continues, 'reply');
  await host.service.update(member.id, { archived: true });
  await waitFor(() => record(lead.id).continues == null);
  const sent = host.store.recentItems(lead.id, 50).filter(item => item.kind === 'x.relay.sent').at(-1)!;
  assert.equal((sent.data.display as { title: string }).title, '对方在归档里');
});

test('what its own subagent sends back goes on from the turn that gave it the work', async () => {
  const parent = await open('主对话');
  const session = parent.session;
  const child = await host.service.send({ requestId: 'sub', from: { kind: 'agent', conversationId: parent.id }, create: { agent: 'claude', kind: 'chat', parentId: parent.id }, text: '子任务' });
  claude.latest.end();
  session.end();
  await waitFor(() => record(parent.id).status === 'idle');
  await host.service.send({ requestId: 'result', from: { kind: 'agent', conversationId: child.conversationId }, conversationId: parent.id, text: '子任务的结果' });
  await waitFor(() => record(parent.id).status === 'running');
  session.end();
  await waitFor(() => record(parent.id).status === 'idle' && ended(parent.id).length === 2);
  assert.equal(ended(parent.id)[1]!.turn!.quiet, false, '用户交给主对话的事由子代理做完，照常通知');
});

async function coordinated() {
  const cwd = `${directory.path}/团队项目`;
  mkdirSync(cwd, { recursive: true });
  const start = async (text: string) => {
    const sent = await host.service.send({ requestId: text, from: { kind: 'user' }, create: { agent: 'claude', kind: 'project', cwd }, text });
    const session = claude.latest;
    return { id: sent.conversationId, session };
  };
  const lead = await start('协调这个项目');
  const member = await start('做前端');
  assert.equal((await callTool(lead.session, 'team_set_role', { role: '协调', coordinator: true })).isError, false);
  assert.equal((await callTool(lead.session, 'team_set_role', { role: '前端', conversation: member.id })).isError, false);
  lead.session.end();
  member.session.end();
  await waitFor(() => record(lead.id).status === 'idle' && record(member.id).status === 'idle');
  await read(lead.id);
  await read(member.id);
  return { lead, member };
}

test('in a project with a coordinator, what a member has for the user goes to the coordinator, and the member stays read', async () => {
  const { lead, member } = await coordinated();
  assert.equal((await callTool(lead.session, 'conversation_send', { to: member.id, text: '做登录页' })).isError, false);
  await waitFor(() => record(member.id).status === 'running');
  assert.match(member.session.sent.at(-1)?.context.join('\n') ?? '', /to the coordinator through notify_user/);
  const passed = await callTool(member.session, 'notify_user', { message: '登录页要用户定一下配色。' });
  assert.match(passed.text, /The coordinator "协调" gets this when your turn ends/);
  member.session.end();
  await waitFor(() => record(member.id).status === 'idle' && ended(member.id).length === 2);
  assert.equal(ended(member.id)[1]!.turn!.quiet, true);
  assert.equal(record(member.id).lastTurnAlert, undefined);
  assert.equal(unread(member.id), false, '成员不变未读');
  await waitFor(() => lead.session.sent.some(input => /由你决定告诉用户什么.*登录页要用户定一下配色。/s.test(input.text)));
  lead.session.end();
});

test('a member\'s turn another conversation started that fails leaves it read, and its sender hears why', async () => {
  const { lead, member } = await coordinated();
  await callTool(lead.session, 'conversation_send', { to: member.id, text: '跑一下构建' });
  lead.session.end();
  await waitFor(() => record(member.id).status === 'running');
  member.session.end('failed', { failure: { class: 'provider', message: '模型服务返回 500' } });
  await waitFor(() => record(member.id).status === 'idle' && record(member.id).lastTurnStatus === 'failed');
  assert.equal(unread(member.id), false, '失败也不让用户的未读变化');
  assert.equal(record(member.id).lastTurnQuiet, true);
  await waitFor(() => lead.session.sent.some(input => /这一轮没有完成：模型服务返回 500/.test(input.text)));
  lead.session.end();
});

test('what the coordinator writes for the user in notify_user is the notification, whole', async () => {
  const { lead, member } = await coordinated();
  await callTool(lead.session, 'conversation_send', { to: member.id, text: '做完告诉我' });
  lead.session.end();
  member.session.emit({ type: 'item', nativeId: 'm', kind: 'assistant', status: 'completed', data: { text: '做完了' } });
  member.session.end();
  await waitFor(() => record(lead.id).status === 'running' && lead.session.sent.some(input => input.text.includes('做完了')));
  const forUser = '登录页做好了。\n\n还差一件事要你定：配色用深色还是浅色。';
  assert.match((await callTool(lead.session, 'notify_user', { message: forUser })).text, /will be notified/);
  lead.session.emit({ type: 'item', nativeId: 'l', kind: 'assistant', status: 'completed', data: { text: '收到，辛苦。' } });
  lead.session.end();
  await waitFor(() => record(lead.id).status === 'idle' && ended(lead.id).some(event => event.turn?.alert));
  assert.equal(record(lead.id).lastTurnAlert, forUser);
  assert.equal(record(lead.id).preview, '收到，辛苦。', '最后回答是给成员的');
  assert.ok(unread(lead.id));
});

test('notify_user refuses the line of `reason` it once took, so the whole of what is for the user goes into `message`', async () => {
  const lead = await open('协调');
  const member = await open('成员');
  member.session.end();
  await waitFor(() => record(member.id).status === 'idle');
  await callTool(lead.session, 'conversation_send', { to: member.id, text: '查一下付款' });
  await waitFor(() => record(member.id).status === 'running');
  const refused = await callTool(member.session, 'notify_user', { reason: '需要你决定怎么处理。' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /`message`.*everything the user should read/);
  const forUser = '支付宝付款从 11-16 起失败了 42 笔，原因是签约过期。\n\n要你定：续签，还是先只留微信支付？';
  assert.match((await callTool(member.session, 'notify_user', { message: forUser })).text, /will be notified/);
  member.session.end();
  await waitFor(() => record(member.id).status === 'idle' && record(member.id).lastTurnAlert === forUser);
});

test('a session opened before the extensions changed opens again for its next turn, with their tools and instructions as they are now', async () => {
  const one = await open('一');
  const first = one.session;
  first.end();
  await waitFor(() => record(one.id).status === 'idle');
  await host.service.send({ requestId: 'again', from: { kind: 'user' }, conversationId: one.id, text: '再来' });
  await waitFor(() => first.sent.some(input => input.text === '再来'));
  first.end();
  await waitFor(() => record(one.id).status === 'idle');
  assert.equal(first.closed, false, '扩展没变，会话接着用');

  await host.extensions.setEnabled('webhooks', false);
  await host.extensions.setEnabled('webhooks', true);
  await host.service.send({ requestId: 'after', from: { kind: 'user' }, conversationId: one.id, text: '更新之后' });
  const reopened = await waitFor(() => claude.sessions.find(session => session !== first && session.sent.some(input => input.text === '更新之后')));
  assert.equal(first.closed, true);
  assert.equal(reopened.options.nativeId, first.nativeId, '接着原来的会话');
  assert.match(reopened.options.instructions ?? '', /notify_user/);
  reopened.end();
});

// 2026-12-27: found by a review; the commands of a stopped turn go on, but nothing showed it, and
// the conversation could move to another machine from under them.
test('a stopped turn whose commands still run in the background goes on until they end, and nothing else holds it', async () => {
  const lead = await open('协调');
  lead.session.backgroundWork = true;
  await host.service.interrupt(lead.id, { kind: 'user' });
  assert.deepEqual([record(lead.id).status, record(lead.id).lastTurnStatus, record(lead.id).continues], ['idle', 'interrupted', 'background']);
  lead.session.backgroundWork = false;
  lead.session.emit({ type: 'ended', error: null });
  assert.equal(record(lead.id).continues ?? null, null);

  await host.service.send({ requestId: 'again', from: { kind: 'user' }, conversationId: lead.id, text: '再来' });
  Object.assign(claude.latest, { backgroundWork: true, wakeupsOnly: true });
  await host.service.interrupt(lead.id, { kind: 'user' });
  assert.equal(record(lead.id).continues ?? null, null);
});
