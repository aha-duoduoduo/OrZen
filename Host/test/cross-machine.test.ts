import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { startHost, type Host } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { preferences } from '../src/extensions/preferences/index.ts';
import { chats } from '../src/extensions/chats/index.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { moves } from '../src/extensions/moves/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { packageVersion } from '../src/server/version.ts';
import { callTool, connect, enrollMachines, FakeDriver, machineConfig, temporaryDirectory, upload, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
const running = new Set<Host>();
const user = { kind: 'user' as const };

beforeEach(() => { directory = temporaryDirectory(); });
afterEach(async () => {
  for (const host of running) await host.close();
  running.clear();
  directory.remove();
});

/// A machine named `name` with a Claude Code of its own that takes history.
async function machine(name: string, config?: Config): Promise<{ host: Host; claude: FakeDriver; config: Config }> {
  const claude = new FakeDriver('claude');
  Object.assign(claude.capabilities, { history: true });
  const own = config ?? await machineConfig(join(directory.path, name), name);
  const host = await startHost({ config: own, agents: [claude], extensions: [chats(), moves(), relay(), handoff(), preferences()], log: () => undefined, version: packageVersion() });
  running.add(host);
  return { host, claude, config: own };
}

async function pair() {
  const a = await machine('A');
  const b = await machine('B');
  enrollMachines([a.host, b.host]);
  await waitFor(() => a.host.machines.find(b.host.info.id)?.online && b.host.machines.find(a.host.info.id)?.online, 10_000);
  return { a, b };
}

const folder = (name: string) => {
  const path = join(directory.path, 'projects', name);
  mkdirSync(path, { recursive: true });
  return path;
};

test('an app moves a chat to a project on another machine: its records, attachments and files go there with their ids, and it is gone here', async () => {
  const { a, b } = await pair();
  const picture = await upload(a.host.port, 'shot.png', 'image/png', Buffer.from('png-bytes'));
  const sent = await a.host.service.send({ requestId: 'r1', from: user, create: { agent: 'claude', kind: 'chat' }, text: '记住暗号 OLIVE', attachmentIds: [picture.id] });
  const chatFolder = a.host.store.conversation(sent.conversationId)!.cwd;
  mkdirSync(join(chatFolder, 'outputs'), { recursive: true });
  writeFileSync(join(chatFolder, 'outputs', 'notes.txt'), '聊天里写的');
  a.claude.latest.emit({ type: 'item', nativeId: 'x', kind: 'assistant', status: 'completed', data: { text: '记住了' } });
  a.claude.latest.end();
  await waitFor(() => a.host.store.conversation(sent.conversationId)!.status === 'idle');

  // A file written there once the move has begun is not among what goes, and stays here.
  const status = b.claude.status.bind(b.claude);
  b.claude.status = async () => {
    writeFileSync(join(chatFolder, 'later.txt'), '移动途中写的');
    return status();
  };
  const client = await connect(a.host.port);
  const target = join(directory.path, 'B-projects', '新项目');
  const moved = await client.call('moves.transfer', { conversationId: sent.conversationId, machine: b.host.info.id, cwd: target });
  assert.deepEqual(moved, { conversationId: sent.conversationId, machine: b.host.info.id, cwd: target });
  await waitFor(() => client.pushed.some(message => message.event === 'transferred'));

  const there = b.host.store.conversation(sent.conversationId)!;
  assert.deepEqual([there.kind, there.cwd, there.transferred?.from, there.transferred?.name], ['project', target, a.host.info.id, 'A']);
  assert.deepEqual(b.host.store.conversationItems(there.id).map(item => item.kind), ['user', 'assistant']);
  const attachment = b.host.store.attachment(picture.id)!;
  assert.equal(readFileSync(attachment.path, 'utf8'), 'png-bytes', '附件按原编号过去');
  assert.equal(readFileSync(join(target, 'OrZen Chats', basename(chatFolder), 'outputs', 'notes.txt'), 'utf8'), '聊天里写的');
  assert.equal(a.host.store.conversation(sent.conversationId), null, '这边删除');
  assert.equal(existsSync(join(chatFolder, 'outputs')), false, '传过去的删掉');
  assert.equal(readFileSync(join(chatFolder, 'later.txt'), 'utf8'), '移动途中写的');
  assert.equal(existsSync(join(target, 'OrZen Chats', basename(chatFolder), 'later.txt')), false);

  // Its agent there starts a session of its own, handed what was said here.
  await b.host.service.send({ requestId: 'r2', from: user, conversationId: there.id, text: '暗号是什么？' });
  const history = JSON.stringify(b.claude.latest.options.history ?? []);
  assert.match(history, /OLIVE/);
  assert.equal(b.claude.latest.options.cwd, target);
  client.socket.close();
});

test('an attachment that comes over short fails the move, which leaves no folder there and keeps the conversation here', async () => {
  const { a, b } = await pair();
  const picture = await upload(a.host.port, 'shot.png', 'image/png', Buffer.from('png-bytes'));
  const sent = await a.host.service.send({ requestId: 'r1', from: user, create: { agent: 'claude', kind: 'chat' }, text: '看图', attachmentIds: [picture.id] });
  a.claude.latest.end();
  await waitFor(() => a.host.store.conversation(sent.conversationId)!.status === 'idle');
  const status = b.claude.status.bind(b.claude);
  b.claude.status = async () => {
    writeFileSync(a.host.store.attachment(picture.id)!.path, 'png');
    return status();
  };
  const client = await connect(a.host.port);
  const target = join(directory.path, 'B-projects', '新', '项目');
  await assert.rejects(client.call('moves.transfer', { conversationId: sent.conversationId, machine: b.host.info.id, cwd: target }), /没有传完整/);
  assert.equal(b.host.store.attachment(picture.id), null);
  assert.equal(b.host.store.conversation(sent.conversationId), null);
  assert.equal(existsSync(join(directory.path, 'B-projects')), false, '为它建的文件夹都删掉');
  assert.ok(a.host.store.conversation(sent.conversationId));
  client.socket.close();
});

test('a move whose answer is lost on the way still ends: this machine asks the other one, and the conversation is there alone', async () => {
  const { a, b } = await pair();
  const sent = await a.host.service.send({ requestId: 'r1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('lost') }, text: '移过去' });
  a.claude.latest.end();
  await waitFor(() => a.host.store.conversation(sent.conversationId)!.status === 'idle');
  const call = a.host.machines.call.bind(a.host.machines);
  a.host.machines.call = (async (id: string, method: string, params?: unknown) => {
    const answer = await call(id, method, params);
    if (method === 'moves.receive') throw new Error('连接断开');
    return answer;
  }) as typeof a.host.machines.call;
  const client = await connect(a.host.port);
  const target = join(directory.path, 'B-projects', '收到了');
  assert.deepEqual(await client.call('moves.transfer', { conversationId: sent.conversationId, machine: b.host.info.id, cwd: target }),
    { conversationId: sent.conversationId, machine: b.host.info.id, cwd: target });
  assert.ok(b.host.store.conversation(sent.conversationId));
  assert.equal(a.host.store.conversation(sent.conversationId), null);
  client.socket.close();
});

test('an agent moves its project\'s conversation to another machine when its turn ends, and goes on there', async () => {
  const { a, b } = await pair();
  const project = folder('A-project');
  const sent = await a.host.service.send({ requestId: 'r1', from: user, create: { agent: 'claude', kind: 'project', cwd: project }, text: '把这个移到 B 上接着做' });
  const agent = a.claude.latest;
  assert.equal((await callTool(agent, 'move_to_project', { folder: 'x', next: 'y', machine: 'Z' })).isError, true, '没有这台主机');
  const target = join(directory.path, 'B-projects', '接着做');
  assert.equal((await callTool(agent, 'move_to_project', { folder: target, next: '继续写', machine: 'b' })).isError, false);
  // While it runs, it cannot leave.
  const client = await connect(a.host.port);
  await assert.rejects(client.call('moves.transfer', { conversationId: sent.conversationId, machine: b.host.info.id, cwd: target }), /正在运行/);
  client.socket.close();
  agent.end();

  await waitFor(() => b.host.store.conversation(sent.conversationId), 10_000);
  await waitFor(() => b.claude.sessions.length > 0, 10_000);
  assert.match(b.claude.latest.sent[0]?.text ?? '', /已从 A 的项目 A-project 移到 B 的项目[\s\S]*继续写/);
  await waitFor(() => a.host.store.conversation(sent.conversationId) === null);
  assert.equal(existsSync(project), true, '原项目的文件夹不动');
});

test('a conversation talks to one on another machine, and an answer for a machine that is away waits until it is back', async () => {
  const { a, b } = await pair();
  const there = await b.host.service.send({ requestId: 'b1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('server') }, text: '服务端的工作' });
  b.claude.latest.end();
  const here = await a.host.service.send({ requestId: 'a1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('app') }, text: '客户端的工作' });
  const sender = a.claude.latest;

  const listed = (JSON.parse((await callTool(sender, 'project_conversations')).text) as { projects: { machine: string; name: string }[] }).projects;
  assert.deepEqual(listed.map(entry => [entry.machine, entry.name]), [['A', 'app'], ['B', 'server']]);
  // Found by the name the apps give it there, as the user says it.
  b.host.store.write(tx => tx.setState('preferences', '', 'values', { projectNames: { [folder('server')]: '后端服务' } }));
  const named = (JSON.parse((await callTool(sender, 'project_conversations', { query: '后端' })).text) as { projects: { machine: string; name: string }[] }).projects;
  assert.deepEqual(named.map(entry => [entry.machine, entry.name]), [['B', '后端服务']]);
  const sent = await callTool(sender, 'conversation_send', { text: '接口改了，请配合', conversationId: there.conversationId, machine: 'B' });
  assert.equal(sent.isError, false, sent.text);
  const delivered = await waitFor(() => b.claude.latest.sent.find(input => input.text === '接口改了，请配合'));
  const receiver = b.claude.latest;
  assert.match(delivered.context[0] ?? '', /on the machine A/);
  const shown = b.host.store.recentItems(there.conversationId, 10).findLast(item => item.kind === 'user')!;
  assert.deepEqual(shown.data.from, { kind: 'agent', conversationId: here.conversationId, machine: a.host.info.id });
  const line = () => a.host.store.recentItems(here.conversationId, 20).find(item => item.kind === 'x.relay.sent')!;
  assert.equal((line().data.display as { machine: string }).machine, b.host.info.id);

  // A word at once that it came, then the work: its result goes back as well.
  assert.equal((await callTool(receiver, 'conversation_reply', { text: '收到，在改' })).isError, false);
  await waitFor(() => sender.steered.some(input => input.text === '收到，在改'), 10_000);
  sender.end();
  receiver.emit({ type: 'item', nativeId: 'w', kind: 'command', status: 'completed', data: { command: 'make' } });
  receiver.emit({ type: 'item', nativeId: 'r', kind: 'assistant', status: 'completed', data: { text: '已配合好' } });
  receiver.end();
  await waitFor(() => a.claude.latest.sent.some(input => input.text === '已配合好'), 10_000);
  assert.equal(line().status, 'completed');
  a.claude.latest.end();

  // A goes away while B works on the second message; B's answer reaches A when it is back.
  await callTool(a.claude.latest, 'conversation_send', { text: '再改一处', conversationId: there.conversationId, machine: 'B' });
  await waitFor(() => b.claude.latest.sent.some(input => input.text === '再改一处'));
  a.claude.latest.end();
  await waitFor(() => a.host.store.conversation(here.conversationId)!.status === 'idle');
  await a.host.close();
  running.delete(a.host);
  b.claude.latest.emit({ type: 'item', nativeId: 'r2', kind: 'assistant', status: 'completed', data: { text: '第二处也好了' } });
  b.claude.latest.end();
  await waitFor(() => !b.host.machines.find(a.host.info.id)?.online, 10_000);
  const back = await machine('A', a.config);
  await waitFor(() => back.claude.sessions.some(session => session.sent.some(input => input.text === '第二处也好了')), 15_000);
});

test('a conversation on another machine is found by its id or its name without naming the machine', async () => {
  const { a, b } = await pair();
  const there = await b.host.service.send({ requestId: 'b1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('server') }, text: '甲乙丙丁' });
  b.claude.latest.end();
  await a.host.service.send({ requestId: 'a1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('app') }, text: '戊己庚' });
  const sender = a.claude.latest;
  const title = b.host.store.conversation(there.conversationId)!.title;

  const byId = await callTool(sender, 'conversation_send', { text: '按编号', conversationId: there.conversationId });
  assert.equal(byId.isError, false, byId.text);
  assert.match(byId.text, /on B\./);
  await waitFor(() => b.claude.latest.sent.some(input => input.text === '按编号'));
  const byName = await callTool(sender, 'conversation_send', { text: '按名字', to: title });
  assert.equal(byName.isError, false, byName.text);
  await waitFor(() => b.claude.sessions.some(session => [...session.sent, ...session.steered].some(input => input.text === '按名字')));

  // Two there with that name: the agent is told which machine each is on, to choose by id.
  await b.host.service.send({ requestId: 'b2', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('other') }, text: '甲乙丙丁' });
  const twice = await callTool(sender, 'conversation_send', { text: '哪一个', to: title });
  assert.equal(twice.isError, true);
  assert.match(twice.text, /More than one/);
  assert.match(twice.text, /on B/);
  const none = await callTool(sender, 'conversation_send', { text: '没有', to: '不存在的名字' });
  assert.equal(none.isError, true);
  assert.match(none.text, /here or on B/);
});

test('a file goes with a message to another machine whole, or the message does not go and the sender hears why', async () => {
  const { a, b } = await pair();
  const there = await b.host.service.send({ requestId: 'b1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('server') }, text: '甲乙' });
  b.claude.latest.end();
  await a.host.service.send({ requestId: 'a1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('app') }, text: '丙丁' });
  const sender = a.claude.latest;
  // Over two pieces, so it is fetched in more than one.
  const bytes = randomBytes(2.5 * 1024 * 1024);
  const path = join(folder('app'), 'save.bin');
  writeFileSync(path, bytes);
  const delivered = (text: string) => b.host.store.recentItems(there.conversationId, 50).filter(item => item.kind === 'user' && item.data.text === text);
  const kept = () => readdirSync(join(b.config.dataDirectory, 'attachments'));
  const call = b.host.machines.call.bind(b.host.machines);
  let pieces = 0;

  // The connection breaks after the first piece.
  b.host.machines.call = (async (id: string, method: string, params?: unknown) => {
    if (method === 'relay.piece' && ++pieces === 2) throw new Error('连接断开');
    return call(id, method, params);
  }) as typeof b.host.machines.call;
  const cut = await callTool(sender, 'conversation_send', { text: '存档', conversationId: there.conversationId, machine: 'B', files: [path] });
  assert.equal(cut.isError, true);
  assert.match(cut.text, /Nothing was sent: save\.bin did not come over whole: 连接断开/);
  assert.deepEqual(delivered('存档'), []);
  assert.deepEqual(kept(), [], '没传完的不留');

  // The file changes on its way: what came is not what was offered.
  pieces = 0;
  b.host.machines.call = (async (id: string, method: string, params?: unknown) => {
    if (method === 'relay.piece' && ++pieces === 2) writeFileSync(path, randomBytes(bytes.length));
    return call(id, method, params);
  }) as typeof b.host.machines.call;
  const changed = await callTool(sender, 'conversation_send', { text: '存档', conversationId: there.conversationId, machine: 'B', files: [path] });
  assert.equal(changed.isError, true);
  assert.match(changed.text, /对不上/);
  assert.deepEqual(delivered('存档'), []);
  assert.deepEqual(kept(), []);

  b.host.machines.call = call;
  writeFileSync(path, bytes);
  const sent = await callTool(sender, 'conversation_send', { text: '存档', conversationId: there.conversationId, machine: 'B', files: [path] });
  assert.equal(sent.isError, false, sent.text);
  assert.match(sent.text, /on B, with the file/);
  const input = await waitFor(() => b.claude.sessions.flatMap(session => session.sent).find(entry => entry.text === '存档'));
  assert.equal(input.attachments[0]!.name, 'save.bin');
  assert.equal(Buffer.compare(readFileSync(input.attachments[0]!.path), bytes), 0);

  // The answer carries a file back.
  const receiver = b.claude.sessions.find(session => session.sent.includes(input))!;
  const back = join(folder('server'), 'fixed.ps1');
  writeFileSync(back, '戊己庚辛');
  const replied = await callTool(receiver, 'conversation_reply', { text: '改好了', files: [back] });
  assert.equal(replied.isError, false, replied.text);
  const answer = await waitFor(() => sender.steered.find(entry => entry.text === '改好了'), 10_000);
  assert.equal(readFileSync(answer.attachments[0]!.path, 'utf8'), '戊己庚辛');

  // A Host that takes no files says so, and gets nothing.
  await b.host.extensions.setEnabled('relay', false);
  const older = await callTool(sender, 'conversation_send', { text: '再一个', conversationId: there.conversationId, machine: 'B', files: [path] });
  assert.equal(older.isError, true);
  assert.match(older.text, /older than files between conversations/);
});

test('a conversation starts a new project on another machine, its folder made there, and hears its answer', async () => {
  const { a, b } = await pair();
  await a.host.service.send({ requestId: 'a1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('app') }, text: '客户端' });
  const sender = a.claude.latest;
  const there = join(directory.path, 'B-projects', '接口服务');
  assert.equal((await callTool(sender, 'conversation_send', { text: 'x', project: join(directory.path, 'B', 'chats', 'x'), machine: 'B' })).isError, true, '聊天的文件夹不行');
  const sent = await callTool(sender, 'conversation_send', { text: '按这些要求写接口服务……', project: there, machine: 'B', title: '接口服务' });
  assert.equal(sent.isError, false, sent.text);
  const created = b.host.store.conversations().find(entry => entry.title === '接口服务')!;
  assert.deepEqual([created.kind, created.cwd], ['project', there]);
  assert.equal(existsSync(there), true);
  const receiver = await waitFor(() => b.claude.sessions.find(session => session.sent.some(input => input.text === '按这些要求写接口服务……')));
  sender.end();
  receiver.emit({ type: 'item', nativeId: 'r', kind: 'assistant', status: 'completed', data: { text: '服务写好了' } });
  receiver.end();
  await waitFor(() => a.claude.latest.sent.some(input => input.text === '服务写好了'), 10_000);
});

/// A chat on A with a file in its folder, done and idle.
async function chatWithFile(a: { host: Host; claude: FakeDriver }) {
  const sent = await a.host.service.send({ requestId: 'c', from: user, create: { agent: 'claude', kind: 'chat' }, text: '写点东西' });
  const chatFolder = a.host.store.conversation(sent.conversationId)!.cwd;
  mkdirSync(join(chatFolder, 'outputs', 'private'), { recursive: true });
  writeFileSync(join(chatFolder, 'outputs', 'notes.txt'), '聊天里写的');
  writeFileSync(join(chatFolder, 'outputs', 'private', 'key.txt'), '只此一份');
  a.claude.latest.end();
  await waitFor(() => a.host.store.conversation(sent.conversationId)!.status === 'idle');
  return { id: sent.conversationId, chatFolder };
}

/// Holds B's taking of a move where it first asks its agents, until `release`.
function holdReceiving(b: { claude: FakeDriver }) {
  let release!: () => void;
  let reached!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const paused = new Promise<void>(resolve => { reached = resolve; });
  const status = b.claude.status.bind(b.claude);
  b.claude.status = async () => { reached(); await held; return status(); };
  return { paused, release };
}

test('a chat folder that cannot be read in full does not move, and stays as it was', async () => {
  const { a, b } = await pair();
  const { id, chatFolder } = await chatWithFile(a);
  chmodSync(join(chatFolder, 'outputs', 'private'), 0o000);
  try {
    const client = await connect(a.host.port);
    await assert.rejects(client.call('moves.transfer', { conversationId: id, machine: b.host.info.id, cwd: folder('B-target') }));
    client.socket.close();
  } finally {
    chmodSync(join(chatFolder, 'outputs', 'private'), 0o755);
  }
  assert.ok(a.host.store.conversation(id), '这边的对话还在');
  assert.equal(readFileSync(join(chatFolder, 'outputs', 'private', 'key.txt'), 'utf8'), '只此一份');
  assert.equal(b.host.store.conversation(id), null);
});

test('a file that changes on its way makes the move fail, and nothing is deleted here', async () => {
  const { a, b } = await pair();
  const { id, chatFolder } = await chatWithFile(a);
  const { paused, release } = holdReceiving(b);
  const client = await connect(a.host.port);
  const moving = client.call('moves.transfer', { conversationId: id, machine: b.host.info.id, cwd: folder('B-target') });
  await paused;
  writeFileSync(join(chatFolder, 'outputs', 'notes.txt'), '聊天里写的，又加了一段');
  release();
  await assert.rejects(moving, /大小/);
  client.socket.close();
  assert.ok(a.host.store.conversation(id));
  assert.equal(readFileSync(join(chatFolder, 'outputs', 'notes.txt'), 'utf8'), '聊天里写的，又加了一段');
  assert.equal(b.host.store.conversation(id), null);
});

test('a message sent to a conversation while it moves is refused, so nothing sent in that time goes with it', async () => {
  const { a, b } = await pair();
  const { id } = await chatWithFile(a);
  const { paused, release } = holdReceiving(b);
  const client = await connect(a.host.port);
  const moving = client.call('moves.transfer', { conversationId: id, machine: b.host.info.id, cwd: folder('B-target') });
  await paused;
  await assert.rejects(a.host.service.send({ requestId: 'late', from: user, conversationId: id, text: '还有一件事' }), /正在移到/);
  release();
  await moving;
  client.socket.close();
  assert.equal(a.host.store.conversation(id), null);
  assert.ok(!b.host.store.conversationItems(id).some(item => item.data.text === '还有一件事'));
});

test('an answer kept for a machine that was away leaves the outbox only once that machine has it', async () => {
  const { a, b } = await pair();
  await a.host.close();
  running.delete(a.host);
  await waitFor(() => !b.host.machines.find(a.host.info.id)?.online, 10_000);
  const kept = { machine: a.host.info.id, reply: { to: 'c-on-a', key: 'k1', text: '好了', status: 'completed', state: '已收到回答', from: { id: 'c-on-b', title: '服务端', cwd: '/srv', kind: 'project' } } };
  b.host.store.write(tx => tx.setState('relay', '', 'outbox', [kept]));
  // Its sending to A is held, as on a slow link, or a Host stopping on the way.
  let release!: () => void;
  let reached!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const sending = new Promise<void>(resolve => { reached = resolve; });
  const machines = b.host.machines as unknown as { call: (id: string, method: string, params: unknown) => Promise<unknown> };
  const call = machines.call.bind(machines);
  machines.call = async (id, method, params) => {
    if (method === 'relay.reply') { reached(); await held; }
    return call(id, method, params);
  };
  await machine('A', a.config);
  await sending;
  assert.deepEqual(b.host.store.state('relay', '', 'outbox'), [kept], '对方确认之前还在待发队列里');
  release();
  await waitFor(() => (b.host.store.state<unknown[]>('relay', '', 'outbox') ?? []).length === 0, 10_000);
});
