import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { CONVERSATION_VARIABLE } from '../src/contracts/agents.ts';
import type { Extension } from '../src/contracts/extensions.ts';
import type { Conversation, Item, RequestChoice } from '../src/contracts/records.ts';
import { ucu } from '../src/extensions/ucu/index.ts';
import { requestDecisions } from '../src/extensions/webhooks/live.ts';
import { quickChoices } from '../src/contracts/request-choices.ts';
import { startHost } from '../src/app.ts';
import { packageVersion } from '../src/server/version.ts';
import { connect, FakeDriver, temporaryDirectory, testConfig, testHost, waitFor } from './helpers.ts';

// A stand-in for `ucu requests`: it repeats the lines added to a file, and writes each command it
// reads to another, answering as the test tells it.
const STAND_IN = `
import { appendFileSync, existsSync, readFileSync, watch } from 'node:fs';
const [events, commands, replies] = process.argv.slice(2, 5);
let sent = 0;
const pump = () => {
  const lines = existsSync(events) ? readFileSync(events, 'utf8').split('\\n').filter(Boolean) : [];
  for (; sent < lines.length; sent += 1) process.stdout.write(lines[sent] + '\\n');
};
setInterval(pump, 10);
process.stdin.setEncoding('utf8');
let rest = '';
process.stdin.on('data', chunk => {
  rest += chunk;
  const lines = rest.split('\\n');
  rest = lines.pop();
  for (const line of lines) {
    appendFileSync(commands, line + '\\n');
    const reply = readFileSync(replies, 'utf8').trim();
    process.stdout.write(JSON.stringify({ type: 'reply', id: JSON.parse(line).id, ...JSON.parse(reply) }) + '\\n');
  }
});
process.stdin.on('end', () => process.exit(0));
`;

let directory: ReturnType<typeof temporaryDirectory>;
let driver: FakeDriver;
let host: Host;
let events: string;
let commands: string;
let replies: string;
let notices: unknown[];

const say = (event: unknown) => appendFileSync(events, `${JSON.stringify(event)}\n`);
const said = (): Record<string, any>[] => existsSync(commands)
  ? readFileSync(commands, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

const actions = [{ id: 'deny', label: '拒绝', style: 'destructive' }, { id: 'allow', label: '允许', style: 'primary' }];
const request = (id: string, conversationId?: string, source = 'ucu') => ({
  id, source, kind: source === 'ucu' ? 'app_access' : 'system_password', title: `想操作 ${id}`, body: '说明', actions,
  origin: { pid: 1, env: conversationId ? { [CONVERSATION_VARIABLE]: conversationId } : {} }
});
const snapshot = (...requests: unknown[]) => say({ type: 'snapshot', requests });

const conversation = (): Promise<Conversation> => host.service.send({
  requestId: 'first', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '开始'
}).then(sent => { driver.latest.end(); return host.store.conversation(sent.conversationId)!; });

const pending = (conversationId: string): Promise<Item> => waitFor(() => host.store.pendingRequests(conversationId)[0]);

beforeEach(async () => {
  directory = temporaryDirectory();
  events = join(directory.path, 'events');
  commands = join(directory.path, 'commands');
  replies = join(directory.path, 'replies');
  const script = join(directory.path, 'stand-in.mjs');
  writeFileSync(script, STAND_IN);
  writeFileSync(replies, '{"ok":true}');
  driver = new FakeDriver();
  notices = [];
  const listener: Extension = { name: 'listener', setup(api) { api.on('noticed', (about, notice) => notices.push([about.id, notice])); } };
  host = await testHost(directory.path, [driver], [ucu({ command: [process.execPath, script, events, commands, replies], restartMs: 20 }), listener]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

test('a request goes to the conversation that caused it, on a card of its own buttons, and a password in the answer is not recorded', async () => {
  const asking = await conversation();
  snapshot(request('r1', asking.id));
  const item = await pending(asking.id);
  assert.equal(item.data.request, 'permission');
  assert.equal(item.data.title, '想操作 r1');
  assert.equal(item.data.description, '说明');
  assert.deepEqual(item.data.choices, actions);
  assert.equal(host.store.conversation(asking.id)?.status, 'waiting');

  host.service.respond(item.id, { choice: 'allow', password: 'secret' }, { kind: 'user' });
  await waitFor(() => said().length === 1);
  assert.deepEqual(said()[0]!.answer, { id: 'r1', action: 'allow', password: 'secret' });
  const answered = host.store.item(item.id)!;
  assert.equal(answered.status, 'answered');
  assert.deepEqual(answered.data.answer, { choice: 'allow' });
  assert.doesNotMatch(JSON.stringify(answered), /secret/);
});

test('an answer that is not one of the buttons is refused, and the request stays', async () => {
  const asking = await conversation();
  snapshot(request('r1', asking.id));
  const item = await pending(asking.id);
  assert.throws(() => host.service.respond(item.id, { decision: 'allowForSession' }, { kind: 'user' }), /没有这个选项/);
  assert.throws(() => host.service.respond(item.id, { choice: 'other' }, { kind: 'user' }), /没有这个选项/);
  assert.equal(host.store.item(item.id)?.status, 'pending');
});

test('allowing and denying, from the lock screen or a notification, are the buttons that allow the least and refuse', async () => {
  const asking = await conversation();
  // UCU's access to an app, its buttons as it gives them.
  const access = [
    { id: 'deny_always', label: '始终拒绝', style: 'destructive' }, { id: 'deny', label: '不允许' },
    { id: 'allow_session', label: '允许本次会话', style: 'primary' }, { id: 'allow_always', label: '始终允许' }
  ];
  snapshot({ ...request('r1', asking.id), actions: access });
  const item = await pending(asking.id);
  assert.deepEqual(requestDecisions(item), ['allow', 'deny']);
  host.service.respond(item.id, { decision: 'allow' }, { kind: 'user' });
  await waitFor(() => said().length === 1);
  assert.deepEqual(said()[0]!.answer, { id: 'r1', action: 'allow_session' });
  assert.deepEqual(host.store.item(item.id)!.data.answer, { choice: 'allow_session' });

  snapshot({ ...request('r2', asking.id), kind: 'dangerous_action', actions: [{ id: 'cancel', label: '取消' }, { id: 'run', label: '继续', style: 'destructive' }] });
  const second = await waitFor(() => host.store.pendingRequests(asking.id).find(each => each.id !== item.id));
  host.service.respond(second.id, { decision: 'deny' }, { kind: 'user' });
  await waitFor(() => said().length === 2);
  assert.deepEqual(said()[1]!.answer, { id: 'r2', action: 'cancel' });

  // Nothing to allow with: a password, or a question of UCU's own.
  const none: RequestChoice[][] = [[{ id: 'cancel', label: '取消' }, { id: 'password', label: '好', style: 'primary', password: true }], [{ id: 'cancel', label: '取消' }]];
  for (const actions of none) {
    assert.equal(quickChoices(actions), null);
  }
});

test('a system dialog no conversation is known for is the machine\'s own, written nowhere; UCU\'s own cards stay on the Mac', async () => {
  const app = await connect(host.port);
  snapshot(request('card1'), request('card2', 'no-such-conversation'));
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(host.service.machineRequests(), []);
  say({ type: 'request.opened', request: request('d1', undefined, 'system') });
  say({ type: 'request.opened', request: request('d2', 'no-such-conversation', 'system') });
  await waitFor(() => host.service.machineRequests().length === 2);
  // The apps are told the list as it changes, and can ask for it.
  const [first] = (await app.call('requests.list')).requests;
  assert.deepEqual([first.kind, first.status, first.data.title, first.data.choices.map((choice: { id: string }) => choice.id)], ['request', 'pending', '想操作 d1', ['deny', 'allow']]);
  assert.equal(app.pushed.filter(message => message.type === 'requests').at(-1)?.requests.length, 2);
  // Answered as any request is, it goes back to UCU; closed on the Mac, it goes.
  assert.throws(() => host.service.respond(first.id, { choice: 'other' }, { kind: 'user' }), /没有这个选项/);
  await app.call('request.respond', { itemId: first.id, answer: { choice: 'allow' } });
  await waitFor(() => said().length === 1);
  assert.deepEqual(said()[0]!.answer, { id: 'd1', action: 'allow' });
  // Denied from a notification's button: its own button that refuses.
  const second = host.service.machineRequests().find(each => each.id !== first.id)!;
  assert.deepEqual(requestDecisions(second), ['allow', 'deny']);
  await app.call('request.respond', { itemId: second.id, answer: { decision: 'deny' } });
  await waitFor(() => said().length === 2);
  assert.deepEqual(said()[1]!.answer, { id: 'd2', action: 'deny' });
  say({ type: 'request.closed', id: 'd2', reason: 'answered_on_mac', action: 'allow', callWaiting: false });
  await waitFor(() => app.pushed.filter(message => message.type === 'requests').at(-1)?.requests.length === 0);
  assert.deepEqual(host.service.machineRequests(), []);
  assert.deepEqual(host.store.conversations(), []);
  assert.equal(driver.sessions.length, 0);
  app.socket.close();
});

test('a request closed elsewhere is taken back, and tells an agent no call is waiting for it', async () => {
  const asking = await conversation();
  snapshot(request('r1', asking.id), request('r2', asking.id));
  await waitFor(() => host.store.pendingRequests(asking.id).length === 2);
  const [first, second] = host.store.pendingRequests(asking.id);

  say({ type: 'request.closed', id: 'r1', reason: 'answered_on_mac', action: 'allow', callWaiting: true });
  await waitFor(() => host.store.item(first!.id)?.status === 'cancelled');
  assert.equal(host.store.conversationTurns(asking.id).length, 1);

  say({ type: 'request.closed', id: 'r2', reason: 'answered_on_mac', action: 'allow', callWaiting: false });
  await waitFor(() => host.store.item(second!.id)?.status === 'cancelled');
  const woken = await waitFor(() => host.store.conversationTurns(asking.id)[1]);
  assert.match(woken.input.text, /用户对“想操作 r2”选择了“允许”/);
  assert.doesNotMatch(woken.input.text, /ucu|requests/i);
});

test('an answer on the phone wakes the agent when the event says so; a request that ran out does not', async () => {
  const asking = await conversation();
  snapshot(request('r1', asking.id), request('r2', asking.id));
  await waitFor(() => host.store.pendingRequests(asking.id).length === 2);
  say({ type: 'request.closed', id: 'r2', reason: 'expired', callWaiting: false });
  await waitFor(() => host.store.pendingRequests(asking.id).length === 1);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(host.store.conversationTurns(asking.id).length, 1);
  const item = await pending(asking.id);
  host.service.respond(item.id, { choice: 'deny' }, { kind: 'user' });
  await waitFor(() => said().length === 1);
  say({ type: 'request.closed', id: 'r1', reason: 'answered', action: 'deny', callWaiting: false });
  const woken = await waitFor(() => host.store.conversationTurns(asking.id)[1]);
  assert.match(woken.input.text, /用户对“想操作 r1”选择了“拒绝”/);
});

test('an answer UCU cannot take asks again, saying so; a dialog already gone does not', async () => {
  writeFileSync(replies, '{"error":"invalid"}');
  const asking = await conversation();
  snapshot(request('r1', asking.id));
  const item = await pending(asking.id);
  host.service.respond(item.id, { choice: 'allow' }, { kind: 'user' });
  const again = await waitFor(() => host.store.pendingRequests(asking.id)[0]);
  assert.notEqual(again.id, item.id);
  assert.match(String(again.data.note), /没有接受/);
  writeFileSync(replies, '{"error":"dialog_gone"}');
  host.service.respond(again.id, { choice: 'allow' }, { kind: 'user' });
  await waitFor(() => said().length === 2);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(host.store.pendingRequests(asking.id).length, 0);
});

test('a new snapshot takes back what is no longer open, keeps the rest, and unknown events pass', async () => {
  const asking = await conversation();
  snapshot(request('r1', asking.id), request('r2', asking.id));
  await waitFor(() => host.store.pendingRequests(asking.id).length === 2);
  const [first, second] = host.store.pendingRequests(asking.id);
  say({ type: 'request.something_new', id: 'r1' });
  snapshot(request('r2', asking.id));
  await waitFor(() => host.store.item(first!.id)?.status === 'cancelled');
  assert.equal(host.store.item(second!.id)?.status, 'pending');
});

test('a system dialog\'s conversation deleted while it waits passes it on', async () => {
  const asking = await conversation();
  snapshot(request('r1', asking.id, 'system'));
  await pending(asking.id);
  await host.service.delete(asking.id);
  await waitFor(() => (host.service.machineRequests()[0]?.data as { title?: string } | undefined)?.title === '想操作 r1');
  assert.equal(host.store.conversations().filter(entry => !entry.deletedAt).length, 0);
});

test('nothing happens without UCU, and nothing until a request comes: no conversation, no error', async () => {
  const quiet = temporaryDirectory();
  const logged: string[] = [];
  const idle = await startHost({
    config: testConfig(quiet.path), agents: [new FakeDriver()], version: packageVersion(), log: event => logged.push(event),
    extensions: [ucu({ command: [join(quiet.path, 'no-such-program')], restartMs: 5 })]
  });
  try {
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(idle.store.conversations(), []);
    assert.deepEqual(logged.filter(event => event.includes('failed') || event.startsWith('ucu.')), []);
  } finally {
    await idle.close();
    quiet.remove();
  }
  snapshot();
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(host.store.conversations(), []);
});

test('a Host started for a test, in a folder of its own, leaves the user\'s UCU alone', async () => {
  const away = temporaryDirectory();
  const test = await startHost({ config: testConfig(away.path), agents: [new FakeDriver()], version: packageVersion(), log: () => {}, extensions: [ucu()] });
  try {
    assert.equal(test.extensions.methods.has('ucu.screenshot'), false, 'not set up');
  } finally {
    await test.close();
    away.remove();
  }
});

test('an updated request takes its card\'s place, saying the password was refused; a picture is fetched from UCU', async () => {
  const asking = await conversation();
  snapshot({ ...request('r1', asking.id), hasScreenshot: true });
  const item = await pending(asking.id);
  assert.deepEqual(item.data.image, { method: 'ucu.screenshot', params: { id: 'r1' } });
  say({ type: 'request.updated', request: { ...request('r1', asking.id), passwordRejected: true } });
  await waitFor(() => host.store.item(item.id)?.status === 'cancelled');
  const again = await pending(asking.id);
  assert.equal(again.data.passwordRejected, true);
  writeFileSync(replies, '{"ok":true,"png":"aGk="}');
  const client = await connect(host.port);
  try {
    assert.deepEqual(await client.call('ucu.screenshot', { id: 'r1' }), { png: 'aGk=' });
    assert.deepEqual(said().at(-1)!.screenshot, 'r1');
  } finally {
    client.socket.close();
  }
});

test('a password filled by a rule is told in the conversation and reported', async () => {
  const asking = await conversation();
  snapshot();
  say({ type: 'request.auto', title: '输入密码的框', rule: 'osascript', at: 't', origin: { env: { [CONVERSATION_VARIABLE]: asking.id } } });
  const item = await waitFor(() => host.store.recentItems(asking.id, 10).find(entry => entry.kind === 'x.ucu.auto'));
  assert.equal((item.data.display as { text: string }).text, '输入密码的框');
  await waitFor(() => notices.length === 1);
  assert.deepEqual(notices[0], [asking.id, { title: '已按规则自动填入密码', body: '输入密码的框' }]);
});
