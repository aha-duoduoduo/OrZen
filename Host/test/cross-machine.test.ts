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

  assert.equal((await callTool(receiver, 'conversation_reply', { text: '收到，在改' })).isError, false);
  await waitFor(() => sender.steered.some(input => input.text === '收到，在改'), 10_000);
  sender.end();
  receiver.emit({ type: 'item', nativeId: 'w', kind: 'command', status: 'completed', data: { command: 'make' } });
  receiver.emit({ type: 'item', nativeId: 'r', kind: 'assistant', status: 'completed', data: { text: '已配合好' } });
  receiver.end();
  await waitFor(() => a.claude.latest.sent.some(input => input.text === '已配合好'), 10_000);
  await waitFor(() => b.host.store.conversationTurns(there.conversationId).at(-1)!.answeredTo);
  assert.deepEqual(b.host.store.conversationTurns(there.conversationId).at(-1)!.answeredTo, [{ conversationId: here.conversationId, machine: a.host.info.id }]);
  assert.equal(line().status, 'completed');
  a.claude.latest.end();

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
  const reachedB = (text: string) => b.claude.sessions.some(session => [...session.sent, ...session.steered].some(input => input.text === text));

  const part = await callTool(sender, 'conversation_send', { text: '部分名字', to: title.slice(1, 3) });
  assert.equal(part.isError, true, part.text);
  assert.match(part.text, /Give its id and its machine/);
  const note = join(folder('app'), 'note.txt');
  writeFileSync(note, '附件内容');
  const namedPart = await callTool(sender, 'conversation_send', { text: '指定远端部分名字', to: title.slice(1, 3), machine: 'B', files: [note] });
  assert.equal(namedPart.isError, true, namedPart.text);
  assert.match(namedPart.text, /Give its id/);
  const local = await callTool(sender, 'conversation_send', { text: '指定本机', to: title, machine: 'A' });
  assert.equal(local.isError, true, local.text);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(reachedB('部分名字') || reachedB('指定远端部分名字') || reachedB('指定本机'), false);

  a.host.extensions.configure('relay', { maxMessages: 3 });
  assert.equal((await callTool(sender, 'conversation_send', { text: '第三条', to: title, machine: 'B' })).isError, false);
  const over = await callTool(sender, 'conversation_send', { text: '第四条', to: title, machine: 'B' });
  assert.equal(over.isError, true, over.text);
  assert.match(over.text, /used their 3 messages/);

  a.host.extensions.configure('relay', { maxMessages: 10 });
  await b.host.service.update(there.conversationId, { title: '旧服务名' });
  await b.host.service.update(there.conversationId, { title: '新服务名' });
  const byFormerNamed = await callTool(sender, 'conversation_send', { text: '按曾用名指定远端', to: '旧服务名', machine: 'B' });
  assert.equal(byFormerNamed.isError, false, byFormerNamed.text);
  assert.match(byFormerNamed.text, /It is called "新服务名" now, no longer "旧服务名"\./);
  const byFormerAway = await callTool(sender, 'conversation_send', { text: '按曾用名跨主机', to: '旧服务名' });
  assert.equal(byFormerAway.isError, false, byFormerAway.text);
  assert.match(byFormerAway.text, /It is called "新服务名" now, no longer "旧服务名"\./);
  await waitFor(() => reachedB('按曾用名指定远端') && reachedB('按曾用名跨主机'));
  const formerPart = await callTool(sender, 'conversation_send', { text: '曾用名部分匹配', to: '服务', machine: 'B' });
  assert.equal(formerPart.isError, true, formerPart.text);
  assert.match(formerPart.text, /Give its id/);
  assert.equal(reachedB('曾用名部分匹配'), false);
  await b.host.service.update(there.conversationId, { title });

  await b.host.service.send({ requestId: 'b2', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('other') }, text: '甲乙丙丁' });
  const twice = await callTool(sender, 'conversation_send', { text: '哪一个', to: title });
  assert.equal(twice.isError, true);
  assert.match(twice.text, /More than one/);
  assert.match(twice.text, /on B/);
  const none = await callTool(sender, 'conversation_send', { text: '没有', to: '不存在的名字' });
  assert.equal(none.isError, true);
  assert.match(none.text, /here or on B/);
});

test('messages to a member on another machine count against its coordinator, stop when lookup fails, and recheck if the coordinator changes while files transfer', async () => {
  const { a, b } = await pair();
  const projectB = folder('team-b');
  await b.host.service.send({ requestId: 'b1', from: user, create: { agent: 'claude', kind: 'project', cwd: projectB }, text: '协调甲' });
  const coord1Session = b.claude.latest;
  assert.equal((await callTool(coord1Session, 'team_set_role', { role: '协调甲', coordinator: true })).isError, false);
  const worker = await b.host.service.send({ requestId: 'b2', from: user, create: { agent: 'claude', kind: 'project', cwd: projectB }, text: '成员' });
  const workerSession = b.claude.latest;
  const coord2 = await b.host.service.send({ requestId: 'b3', from: user, create: { agent: 'claude', kind: 'project', cwd: projectB }, text: '协调乙' });
  const coord2Session = b.claude.latest;
  await a.host.service.send({ requestId: 'a1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('app') }, text: '发起方' });
  const sender = a.claude.latest;

  a.host.extensions.configure('relay', { maxMessages: 1 });
  const first = await callTool(sender, 'conversation_send', { text: '给成员第一条', to: '成员', machine: 'B' });
  assert.equal(first.isError, false, first.text);
  assert.match(first.text, /coordinator/);
  await waitFor(() => coord1Session.steered.some(input => input.text === '给成员第一条'));
  assert.equal(workerSession.steered.length, 0);

  const second = await callTool(sender, 'conversation_send', { text: '给成员第二条', to: '成员', machine: 'B' });
  assert.equal(second.isError, true, second.text);
  assert.match(second.text, /used their 1 messages/);
  assert.equal(coord1Session.steered.some(input => input.text === '给成员第二条'), false);

  // A lookup failure stops delivery instead of falling back to checking by name.
  a.host.extensions.configure('relay', { maxMessages: 5 });
  const callA = a.host.machines.call.bind(a.host.machines);
  let delivered = 0;
  a.host.machines.call = (async (id: string, method: string, params?: unknown) => {
    if (method === 'relay.find') throw new Error('查询超时');
    if (method === 'relay.deliver') delivered += 1;
    return callA(id, method, params);
  }) as typeof a.host.machines.call;
  const failed = await callTool(sender, 'conversation_send', { text: '查不到时不发', to: '成员', machine: 'B' });
  assert.equal(failed.isError, true, failed.text);
  assert.equal(delivered, 0);
  a.host.machines.call = callA;

  const sender2Sent = await a.host.service.send({ requestId: 'a2', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('app2') }, text: '发起方二' });
  const sender2 = a.claude.latest;
  a.host.extensions.configure('relay', { maxMessages: 1 });
  assert.equal((await callTool(coord2Session, 'team_set_role', { role: '协调乙', coordinator: true })).isError, false);
  assert.equal((await callTool(sender2, 'conversation_send', { text: '先占满协调乙', to: coord2.conversationId, machine: 'B' })).isError, false);
  assert.equal((await callTool(coord1Session, 'team_set_role', { role: '协调甲', coordinator: true })).isError, false);

  const file = join(folder('app2'), 'payload.txt');
  writeFileSync(file, '测试附件');
  const callB = b.host.machines.call.bind(b.host.machines);
  let switched = false;
  b.host.machines.call = (async (id: string, method: string, params?: unknown) => {
    if (method === 'relay.piece' && !switched) {
      switched = true;
      assert.equal((await callTool(coord2Session, 'team_set_role', { role: '协调乙', coordinator: true })).isError, false);
    }
    return callB(id, method, params);
  }) as typeof b.host.machines.call;
  const blocked = await callTool(sender2, 'conversation_send', { text: '切换后应拦下', to: worker.conversationId, machine: 'B', files: [file] });
  b.host.machines.call = callB;
  assert.equal(switched, true);
  assert.equal(blocked.isError, true, blocked.text);
  assert.match(blocked.text, /used their 1 messages/);
  assert.equal(coord2Session.steered.some(input => input.text === '切换后应拦下'), false);
  assert.deepEqual(readdirSync(join(b.config.dataDirectory, 'attachments')), []);
  assert.ok(sender2Sent.conversationId);
});

test('a file goes with a message to another machine whole, or the message does not go and the sender hears why', async () => {
  const { a, b } = await pair();
  const there = await b.host.service.send({ requestId: 'b1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('server') }, text: '甲乙' });
  b.claude.latest.end();
  const here = await a.host.service.send({ requestId: 'a1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('app') }, text: '丙丁' });
  const sender = a.claude.latest;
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

  const receiver = b.claude.sessions.find(session => session.sent.includes(input))!;
  const back = join(folder('server'), 'fixed.ps1');
  writeFileSync(back, '戊己庚辛');
  const replied = await callTool(receiver, 'conversation_reply', { text: '改好了', files: [back] });
  assert.equal(replied.isError, false, replied.text);
  const answer = await waitFor(() => sender.steered.find(entry => entry.text === '改好了'), 10_000);
  assert.equal(readFileSync(answer.attachments[0]!.path, 'utf8'), '戊己庚辛');

  const log = join(folder('server'), 'run.log');
  writeFileSync(log, `开头\n${'z'.repeat(6_000)}`);
  await callTool(receiver, 'conversation_reply', { text: '日志', files: [log] });
  const logged = await waitFor(() => sender.steered.find(entry => entry.text === '日志'), 10_000);
  assert.deepEqual(logged.attachments, []);
  const at = /- run\.log .*, at (.+)/.exec(logged.context.join('\n'))![1]!;
  assert.ok(at.startsWith(a.config.dataDirectory));
  assert.equal(readFileSync(at, 'utf8').length, 6_003);

  await b.host.extensions.setEnabled('relay', false);
  const older = await callTool(sender, 'conversation_send', { text: '再一个', conversationId: there.conversationId, machine: 'B', files: [path] });
  assert.equal(older.isError, true);
  assert.match(older.text, /older than files between conversations/);
  await b.host.extensions.setEnabled('relay', true);

  sender.end();
  await waitFor(() => a.host.store.conversation(here.conversationId)?.status === 'idle');
  await a.host.service.delete(here.conversationId);
  const unsent = await callTool(receiver, 'conversation_reply', { text: '再一份', files: [log] });
  assert.equal(unsent.isError, true, unsent.text);
  assert.match(unsent.text, /gone from A/);
});

test('an answer or a message whose files are still coming goes to the coordinator that took over meanwhile', async () => {
  const { a, b } = await pair();
  const app = folder('app');
  const lead = await a.host.service.send({ requestId: 'a1', from: user, create: { agent: 'claude', kind: 'project', cwd: app }, text: '协调' });
  await b.host.service.send({ requestId: 'b1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('server') }, text: '服务端' });
  const other = b.claude.latest;
  const file = join(folder('server'), 'log.txt');
  writeFileSync(file, '日志');
  let coordinator = { id: lead.conversationId, session: a.claude.latest };
  assert.equal((await callTool(coordinator.session, 'team_set_role', { role: '协调', coordinator: true })).isError, false);
  assert.equal((await callTool(coordinator.session, 'conversation_send', { to: '服务端', text: '要日志' })).isError, false);
  await waitFor(() => other.steered.some(input => input.text === '要日志'));

  const call = a.host.machines.call.bind(a.host.machines);
  for (const [tool, args] of [['conversation_reply', { text: '日志在这里' }], ['conversation_send', { to: lead.conversationId, text: '另一份日志' }]] as const) {
    const old = coordinator;
    let handed = false;
    a.host.machines.call = (async (id: string, method: string, params?: unknown) => {
      if (method === 'relay.piece' && !handed) {
        handed = true;
        assert.equal((await callTool(old.session, 'role_handover', { summary: '接着协调' })).isError, false);
        old.session.end();
        await waitFor(() => a.host.store.conversation(old.id)?.archivedAt);
      }
      return call(id, method, params);
    }) as typeof a.host.machines.call;
    const sent = await callTool(other, tool, { ...args, files: [file] });
    assert.equal(sent.isError, false, sent.text);
    assert.ok(handed);
    const heir = a.host.store.conversations().find(entry => entry.cwd === app && entry.id !== old.id)!;
    const has = (id: string) => a.host.store.conversationItems(id).some(item => item.kind === 'user' && item.data.text === args.text);
    await waitFor(() => has(heir.id) || has(old.id));
    assert.deepEqual([has(heir.id), has(old.id)], [true, false], tool);
    assert.ok(a.host.store.conversation(old.id)?.archivedAt);
    coordinator = { id: heir.id, session: a.claude.latest };
  }
});

test('a Host older than notices answers one, which wakes no one', async () => {
  const { a, b } = await pair();
  const there = await b.host.service.send({ requestId: 'b1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('server') }, text: '服务端' });
  b.claude.latest.end();
  const here = await a.host.service.send({ requestId: 'a1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('app') }, text: '客户端' });
  const call = a.host.machines.call.bind(a.host.machines);
  a.host.machines.call = (async (id: string, method: string, params?: unknown) => {
    const { notice: _notice, ...known } = params as Record<string, unknown>;
    return call(id, method, method === 'relay.deliver' ? known : params);
  }) as typeof a.host.machines.call;
  const heard = () => a.host.store.conversationItems(here.conversationId).filter(item => item.kind === 'user').map(item => item.data.text);
  const sender = a.claude.latest;
  const answer = async (text: string, notice: boolean) => {
    assert.equal((await callTool(sender, 'conversation_send', { to: there.conversationId, text, notice })).isError, false);
    const receiver = await waitFor(() => b.claude.sessions.find(session => session.sent.at(-1)?.text === text));
    receiver.emit({ type: 'item', nativeId: text, kind: 'assistant', status: 'completed', data: { text: `答：${text}` } });
    receiver.end();
    await waitFor(() => b.host.store.conversation(there.conversationId)!.status === 'idle');
  };
  await answer('只是告知', true);
  await answer('一个问题', false);
  await waitFor(() => heard().includes('答：一个问题'), 10_000);
  assert.deepEqual(heard(), ['客户端', '答：一个问题']);
  const told = a.host.store.conversationItems(here.conversationId).find(item => item.kind === 'x.relay.sent')!;
  assert.deepEqual([told.status, (told.data.display as { title: string }).title], ['completed', '已通知']);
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

// 2026-12-19: machines with no projects, and those offline, were missing from the list, so an
// agent did not know of them; and a new conversation on another machine had to be in a project.
test('the list names every machine, with no projects or offline, and a plain conversation starts on any', async () => {
  const [a, b, c, d] = [await machine('A'), await machine('B'), await machine('C'), await machine('D')];
  enrollMachines([a.host, b.host, c.host, d.host]);
  const hosts = [a, b, c, d].map(entry => entry.host);
  await waitFor(() => hosts.every(one => hosts.every(other => one === other || one.machines.find(other.info.id)?.online)), 10_000);
  await d.host.close();
  running.delete(d.host);
  await waitFor(() => !a.host.machines.find(d.host.info.id)?.online, 10_000);
  await b.host.service.send({ requestId: 'b1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('server') }, text: '服务端' });
  await a.host.service.send({ requestId: 'a1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('app') }, text: '客户端' });
  const sender = a.claude.latest;
  const listed = JSON.parse((await callTool(sender, 'project_conversations')).text) as { machines: Array<{ name: string; online: boolean; projects?: number | string }> };
  assert.deepEqual(listed.machines.map(entry => [entry.name, entry.online, entry.projects]).sort(),
    [['A', true, 1], ['B', true, 1], ['C', true, 'none'], ['D', false, undefined]]);

  assert.equal((await callTool(sender, 'conversation_send', { text: 'x', machine: 'C', role: '测试' })).isError, true, '角色属于项目');
  const away = await callTool(sender, 'conversation_send', { text: '甲乙丙', machine: 'C', title: '普通对话' });
  assert.equal(away.isError, false, away.text);
  const there = await waitFor(() => c.host.store.conversations().find(entry => entry.title === '普通对话'));
  assert.equal(there.kind, 'chat');
  const here = await callTool(sender, 'conversation_send', { text: '丁戊', title: '这里的普通对话' });
  assert.equal(here.isError, false, here.text);
  assert.equal(a.host.store.conversations().find(entry => entry.title === '这里的普通对话')?.kind, 'chat');
  assert.equal((await callTool(sender, 'conversation_send', { text: 'x' })).isError, true, '没有对象也没有标题');
});

// 2026-12-26: chats an agent started on another machine piled up there, as it could not archive them.
test('an agent archives a conversation on another machine and brings it back; one unclear, running or out of reach stays as it is', async () => {
  const { a, b } = await pair();
  const start = async (on: typeof a, title: string) => {
    const { conversationId } = await on.host.service.send({ requestId: `start:${title}`, from: user, create: { agent: 'claude', kind: 'chat' }, text: '甲乙丙丁' });
    const session = on.claude.latest;
    session.end();
    await waitFor(() => on.host.store.conversation(conversationId)!.status === 'idle');
    await on.host.service.update(conversationId, { title });
    return { id: conversationId, session, archived: () => on.host.store.conversation(conversationId)!.archivedAt !== null };
  };
  const there = await start(b, '临时一');
  const near = await start(a, '临时一号');
  const self = await a.host.service.send({ requestId: 'self', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('app') }, text: '戊己庚' });
  const caller = a.claude.latest;
  const ask = (conversation: string, more: Record<string, unknown> = {}) => callTool(caller, 'conversation_archive', { conversation, ...more });
  const refused = async (reason: RegExp, conversation: string, more: Record<string, unknown> = {}) => {
    const answer = await ask(conversation, more);
    assert.equal(answer.isError, true, answer.text);
    assert.match(answer.text, reason);
  };

  // The whole name is the one on B, though it is part of a name here.
  const byName = await ask('临时一');
  assert.deepEqual([byName.isError, byName.text], [false, '"临时一" on B is archived.']);
  assert.deepEqual([there.archived(), near.archived()], [true, false]);
  assert.match((await ask(there.id)).text, /was archived already/);
  assert.equal((await ask(there.id, { archived: false })).text, '"临时一" on B is back from the archive.');
  assert.equal(there.archived(), false);
  await b.host.service.update(there.id, { title: '临时二' });
  assert.equal((await ask('临时一', { machine: 'B' })).isError, false, 'a former name');
  assert.equal(there.archived(), true);
  await ask(there.id, { archived: false, machine: 'B' });

  await refused(/Give its id/, '时二');
  await refused(/Give its id/, '时二', { machine: 'B' });
  await refused(/No conversation is called/, '临时二', { machine: 'A' });
  await refused(/no machine named C/, '临时二', { machine: 'C' });
  await refused(/That is this conversation/, self.conversationId);
  const twin = await start(b, '临时二');
  await refused(/More than one/, '临时二');
  // Names here that only have it in them hide neither the one on B nor the two.
  await start(a, '临时二号');
  await refused(/More than one conversation is called "临时二".* on B/, '临时二');
  await start(a, '临时二组');
  await b.host.service.update(twin.id, { title: '临时三' });
  assert.equal((await ask('临时二')).text, '"临时二" on B is archived.');
  await ask(there.id, { archived: false });
  await b.host.service.send({ requestId: 'again', from: user, conversationId: there.id, text: '辛壬' });
  await refused(/正在运行|running/, there.id);
  b.claude.latest.end();
  await waitFor(() => b.host.store.conversation(there.id)!.status === 'idle');
  const deleted = await callTool(caller, 'conversation_delete', { conversation: twin.id });
  assert.equal(deleted.isError, true, 'deleting stays on this machine');
  assert.equal(b.host.store.conversation(twin.id)!.deletedAt ?? null, null);

  const call = a.host.machines.call.bind(a.host.machines);
  a.host.machines.call = (async (id: string, method: string, params?: unknown, signal?: AbortSignal) => {
    if (method === 'relay.archive') throw new Error('不支持 relay.archive');
    return call(id, method, params, signal);
  }) as typeof a.host.machines.call;
  await refused(/older than archiving.*Nothing was changed/, there.id);
  // B restarted before it answered: it may have done it.
  a.host.machines.call = (async (id: string, method: string, params?: unknown, signal?: AbortSignal) => {
    if (method === 'relay.archive') throw Object.assign(new Error('对方重启过'), { code: 'gone' });
    return call(id, method, params, signal);
  }) as typeof a.host.machines.call;
  await refused(/not known whether/, there.id);
  a.host.machines.call = call;

  await b.host.close();
  running.delete(b.host);
  await waitFor(() => !a.host.machines.find(b.host.info.id)?.online, 10_000);
  await refused(/Offline, so not searched: B\..*Nothing was changed/, there.id);
  await refused(/B cannot be reached now\. Nothing was changed/, there.id, { machine: 'B' });
  const back = await machine('B', b.config);
  await waitFor(() => a.host.machines.find(b.host.info.id)?.online, 15_000);
  assert.deepEqual([there.id, twin.id].map(id => back.host.store.conversation(id)!.archivedAt), [null, null]);
});

// 2026-12-27: found by a review; the name of a conversation on another machine, or of an archived
// one, deleted the one here with that in its name, its subagents with it.
test('an agent deletes a conversation by its id or a name only it has, whole; any other name deletes nothing and gives the ids', async () => {
  const a = await machine('A');
  const start = async (title: string, cwd: string) => {
    const { conversationId } = await a.host.service.send({ requestId: crypto.randomUUID(), from: user, create: { agent: 'claude', kind: 'project', cwd }, text: '甲乙丙丁' });
    a.claude.latest.end();
    await waitFor(() => a.host.store.conversation(conversationId)!.status === 'idle');
    await a.host.service.update(conversationId, { title });
    return conversationId;
  };
  const near = await start('临时一号', folder('app'));
  const old = await start('协调', folder('app'));
  await a.host.service.update(old, { archived: true });
  const current = await start('协调', folder('app'));
  const elsewhere = await start('整理', folder('other'));
  const beside = await start('整理', folder('app'));
  const renamed = await start('原名', folder('app'));
  await a.host.service.update(renamed, { title: '新名' });
  await a.host.service.send({ requestId: 'self', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('app') }, text: '戊己庚' });
  const caller = a.claude.latest;
  const ask = (conversation: string) => callTool(caller, 'conversation_delete', { conversation });
  const there = (id: string) => Boolean(a.host.store.conversation(id));
  const refused = async (name: string, ids: string[]) => {
    const answer = await ask(name);
    assert.equal(answer.isError, true, answer.text);
    for (const id of ids) assert.ok(there(id) && answer.text.includes(id), answer.text);
  };
  await refused('临时一', [near]);
  await refused('协调', [old, current]);
  await refused('整理', [elsewhere, beside]);
  await refused('原名', [renamed]);
  const spaced = await start('方案  Ａ B', folder('app'));
  await refused('方案 Ａ B', [spaced]);
  await refused('方案  Ａ b', [spaced]);
  await refused('整 理', [elsewhere, beside]);
  const joined = await start('方案Ａ B', folder('app'));
  await refused('方案Ａ B', [spaced, joined]);
  await refused('重复', await Array.from({ length: 9 }).reduce<Promise<string[]>>(async made => [...await made, await start('重复', folder('app'))], Promise.resolve([])));

  assert.equal((await ask(old)).isError, false);
  assert.deepEqual([there(old), there(current)], [false, true]);
  assert.equal((await ask('临时一号')).isError, false);
  assert.equal(there(near), false);
});

// 2026-12-27: found by a review; a machine's name is its system's, which two may share.
test('a name two machines share picks neither: their ids are given, and an id picks one', async () => {
  const a = await machine('A');
  const one = await machine('同名', await machineConfig(join(directory.path, 'one'), '同名'));
  const two = await machine('同名', await machineConfig(join(directory.path, 'two'), '同名'));
  enrollMachines([a.host, one.host, two.host]);
  await waitFor(() => [one, two].every(entry => a.host.machines.find(entry.host.info.id)?.online), 10_000);
  await a.host.service.send({ requestId: 'self', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('app') }, text: '甲乙' });
  const caller = a.claude.latest;
  const ids = [one.host.info.id, two.host.info.id];
  const listed = JSON.parse((await callTool(caller, 'project_conversations', {})).text) as { machines: { name: string; id?: string }[] };
  assert.deepEqual(listed.machines.filter(entry => entry.name === '同名').map(entry => entry.id).sort(), [...ids].sort());
  assert.equal(listed.machines.find(entry => entry.name === 'A')!.id, undefined);
  for (const [tool, args] of [
    ['conversation_send', { text: '丙丁', title: '新的' }], ['conversation_archive', { conversation: '新的' }], ['move_to_project', { folder: 'x', next: '戊' }]
  ] as [string, Record<string, unknown>][]) {
    const answer = await callTool(caller, tool, { ...args, machine: '同名' });
    assert.equal(answer.isError, true, answer.text);
    for (const id of ids) assert.ok(answer.text.includes(id), answer.text);
  }
  const sent = await callTool(caller, 'conversation_send', { text: '丙丁', title: '新的', machine: two.host.info.id });
  assert.equal(sent.isError, false, sent.text);
  assert.deepEqual([one, two].map(entry => entry.host.store.conversations().length), [0, 1]);
});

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

/// 2026-12-12: what another machine sent while a Host closed was refused, and its sender let it go:
/// an answer was lost, its line already marked as answered.
test('an answer and a message that come while a Host closes arrive once it is back, each once', { timeout: 40_000 }, async () => {
  const { a, b } = await pair();
  const there = await b.host.service.send({ requestId: 'b1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('server') }, text: '服务端' });
  b.claude.latest.end();
  const here = await a.host.service.send({ requestId: 'a1', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('app') }, text: '客户端' });
  await callTool(a.claude.latest, 'conversation_send', { text: '请看一下', conversationId: there.conversationId, machine: 'B' });
  await waitFor(() => b.claude.latest.sent.some(input => input.text === '请看一下'));
  a.claude.latest.end();
  await waitFor(() => a.host.store.conversation(here.conversationId)!.status === 'idle');
  const other = await b.host.service.send({ requestId: 'b2', from: user, create: { agent: 'claude', kind: 'project', cwd: folder('tools') }, text: '工具' });
  const [answering, sending] = [b.claude.sessions.find(session => session.sent.some(input => input.text === '请看一下'))!, b.claude.latest];

  let release = () => {};
  a.claude.latest.close = () => new Promise<void>(resolve => { release = resolve; });
  const closing = a.host.close();
  running.delete(a.host);
  answering.emit({ type: 'item', nativeId: 'r', kind: 'assistant', status: 'completed', data: { text: '看过了' } });
  answering.end();
  const sent = callTool(sending, 'conversation_send', { text: '另一件事', conversationId: here.conversationId, machine: 'A' });
  await new Promise(resolve => setTimeout(resolve, 300));
  release();
  await closing;
  const back = await machine('A', a.config);
  const said = () => back.host.store.conversationItems(here.conversationId).filter(item => item.kind === 'user').map(item => String(item.data.text));
  await waitFor(() => said().includes('看过了') && said().includes('另一件事'), 20_000);
  assert.equal((await sent).isError, false);
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.deepEqual(said().sort(), ['客户端', '看过了', '另一件事'].sort());
  assert.equal(back.host.store.conversationItems(here.conversationId).find(item => item.kind === 'x.relay.sent')?.status, 'completed');
  assert.deepEqual(b.host.store.state('relay', '', 'outbox') ?? [], []);
  assert.ok(b.host.store.conversation(other.conversationId));
});
