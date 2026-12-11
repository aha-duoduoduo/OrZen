import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { callTool, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let claude: FakeDriver;
let codex: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  claude = new FakeDriver('claude');
  codex = new FakeDriver('codex');
  host = await testHost(directory.path, [claude, codex], [relay()]);
  host.extensions.configure('relay', { maxMessages: 2 });
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const project = (name: string) => {
  const path = `${directory.path}/${name}`;
  mkdirSync(path, { recursive: true });
  return path;
};
const open = async (agent: string, name: string, text: string) => host.service.send({
  requestId: `${name}:${text}`, from: { kind: 'user' }, create: { agent, kind: 'project', cwd: project(name), permissionMode: 'default' }, text
});
const sentItems = (conversationId: string) => host.store.recentItems(conversationId, 50).filter(item => item.kind === 'x.relay.sent');

test('work a conversation went on with in the background answers its sender again once it is done', async () => {
  const a = await open('claude', 'a', '要一个构建');
  const sender = claude.latest;
  await callTool(sender, 'conversation_send', { text: '构建一下', project: project('b'), title: '构建', agent: 'claude' });
  const receiver = claude.latest;
  const created = host.store.conversations().find(entry => entry.title === '构建')!;
  sender.end();

  // It answers while the build goes on in the background: its sender hears, and that more comes.
  receiver.backgroundWork = true;
  receiver.emit({ type: 'item', nativeId: 'r1', kind: 'assistant', status: 'completed', data: { text: '构建在后台跑' } });
  receiver.end();
  await waitFor(() => sender.sent.length === 2);
  assert.equal(sender.sent[1]?.text, '构建在后台跑');
  assert.match(sender.sent[1]?.context[0] ?? '', /comes to you as another message/);
  sender.end();

  // The turn its agent begins once the build is done answers it too.
  receiver.backgroundWork = false;
  receiver.emit({ type: 'turnStarted' });
  await waitFor(() => host.store.latestTurn(created.id)?.status === 'running');
  receiver.emit({ type: 'item', nativeId: 'r2', kind: 'assistant', status: 'completed', data: { text: '构建好了' } });
  receiver.end();
  await waitFor(() => sender.sent.length === 3);
  assert.equal(sender.sent[2]?.text, '构建好了');
  assert.match(sender.sent[2]?.context[0] ?? '', /It waits for no answer: go on with your work, and send it another message only if/);
  sender.end();

  // Later turns its agent begins by itself are its own.
  receiver.emit({ type: 'turnStarted' });
  await waitFor(() => host.store.latestTurn(created.id)?.status === 'running');
  receiver.end();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(sender.sent.length, 3);
  assert.equal(host.store.latestTurn(a.conversationId)?.status, 'completed');
});

test('a conversation starts one in another project, and only the answer comes back', async () => {
  const a = await open('claude', 'a', '改接口');
  const sender = claude.latest;
  const b = await open('codex', 'b', '之前的工作');
  codex.latest.end();

  const listed = JSON.parse((await callTool(sender, 'project_conversations')).text);
  // This conversation's project first, this conversation marked in it.
  assert.equal(listed.this.conversationId, a.conversationId);
  assert.deepEqual(listed.projects.map((entry: { name: string }) => entry.name), ['a', 'b']);
  assert.equal(listed.projects[0].conversations[0].this, true);
  assert.equal(listed.projects[1].conversations[0].conversationId, b.conversationId);
  assert.deepEqual(listed.agents.map((entry: { agent: string }) => entry.agent), ['claude', 'codex']);
  assert.equal((await callTool(sender, 'conversation_send', { text: 'x', project: join(directory.path, 'chats', 'x') })).isError, true, '聊天自己的文件夹不是项目');
  assert.equal((await callTool(sender, 'conversation_send', { text: 'x', project: '../外面' })).isError, true);
  assert.equal((await callTool(sender, 'conversation_send', { text: 'x', conversationId: a.conversationId })).isError, true);

  const sent = await callTool(sender, 'conversation_send', { text: '接口改了，请配合', project: project('b'), title: '配合接口', agent: 'claude' });
  assert.equal(sent.isError, false);
  const receiver = claude.latest;
  assert.notEqual(receiver, sender);
  const created = host.store.conversations().find(entry => entry.title === '配合接口')!;
  // A peer, not a child, kept within what the sender may do.
  assert.deepEqual([created.parentId, created.cwd, created.permissionMode], [null, project('b'), 'default']);
  assert.equal(receiver.sent[0]?.text, '接口改了，请配合');
  assert.match(receiver.sent[0]?.context[0] ?? '', new RegExp(`comes from the agent of conversation ${a.conversationId}`));
  const shown = host.store.recentItems(created.id, 10).find(item => item.kind === 'user')!;
  assert.equal(shown.data.text, '接口改了，请配合');
  assert.deepEqual(shown.data.from, { kind: 'agent', conversationId: a.conversationId });
  const [item] = sentItems(a.conversationId);
  assert.deepEqual([item?.status, (item?.data.display as { conversation: string }).conversation], ['running', created.id]);

  sender.end();
  receiver.emit({ type: 'item', nativeId: 'r', kind: 'assistant', status: 'completed', data: { text: '已配合好' } });
  receiver.end();
  await waitFor(() => sender.sent.length === 2);
  assert.equal(sender.sent[1]?.text, '已配合好');
  assert.match(sender.sent[1]?.context[0] ?? '', /is the answer of conversation/);
  assert.deepEqual(host.store.latestTurn(a.conversationId)!.from, { kind: 'agent', conversationId: created.id });
  assert.equal(sentItems(a.conversationId)[0]?.status, 'completed');

  // Answering the answer sends nothing back by itself.
  sender.end();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(receiver.sent.length, 1);
});

test('a message joins a running turn at once, and the answer of that turn goes back to each sender', async () => {
  const a = await open('claude', 'a', '开始');
  const sender = claude.latest;
  const b = await open('codex', 'b', '在运行');
  const receiver = codex.latest;
  const c = await open('claude', 'c', '第三个');
  const third = claude.latest;

  assert.match((await callTool(sender, 'conversation_send', { text: '第一条', conversationId: b.conversationId })).text, /joined its turn/);
  await callTool(sender, 'conversation_send', { text: '第二条', conversationId: b.conversationId });
  await callTool(third, 'conversation_send', { text: '第三条', conversationId: b.conversationId });
  assert.deepEqual(receiver.steered.map(input => input.text), ['第一条', '第二条', '第三条']);
  assert.match(receiver.steered[0]?.context[0] ?? '', new RegExp(`comes from the agent of conversation ${a.conversationId}`));
  const shown = host.store.recentItems(b.conversationId, 20).filter(item => item.kind === 'user').at(-1)!;
  assert.deepEqual(shown.data.from, { kind: 'agent', conversationId: c.conversationId });
  assert.equal(host.store.openTurns(b.conversationId).filter(turn => turn.status === 'queued').length, 0);

  sender.end();
  third.end();
  receiver.emit({ type: 'item', nativeId: 'r', kind: 'assistant', status: 'completed', data: { text: '都处理了' } });
  receiver.end();
  await waitFor(() => sender.sent.length === 2 && third.sent.length === 2);
  assert.equal(sender.sent[1]?.text, '都处理了', '同一个发送方只收到一次回答');
  assert.equal(third.sent[1]?.text, '都处理了');
  assert.deepEqual(sentItems(a.conversationId).map(item => item.status), ['completed', 'completed']);
  assert.equal(sentItems(c.conversationId)[0]?.status, 'completed');

  // Going on after an answer asks for nothing back.
  sender.end();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(receiver.sent.length, 1);
});

test('a message to an agent that cannot take one while it runs waits, and two conversations have a limit', async () => {
  const a = await open('claude', 'a', '开始');
  const sender = claude.latest;
  const b = await open('codex', 'b', '在运行');
  const receiver = codex.latest;
  receiver.canSteer = false;

  const first = await callTool(sender, 'conversation_send', { text: '第一条', conversationId: b.conversationId });
  assert.match(first.text, /waits for its turn to end/);
  assert.equal(receiver.sent.length, 1);
  receiver.end();
  await waitFor(() => receiver.sent.length === 2);
  assert.equal(receiver.sent[1]?.text, '第一条');

  await callTool(sender, 'conversation_send', { text: '第二条', conversationId: b.conversationId });
  const third = await callTool(sender, 'conversation_send', { text: '第三条', conversationId: b.conversationId });
  assert.equal(third.isError, true);
  assert.match(third.text, /used their 2 messages/);
  assert.equal(sentItems(a.conversationId).length, 2);
});

test('a stopped conversation sends no answer', async () => {
  const a = await open('claude', 'a', '开始');
  const sender = claude.latest;
  const b = await open('codex', 'b', '空闲');
  codex.latest.end();
  sender.end();
  await host.service.send({ requestId: 'again', from: { kind: 'user' }, conversationId: a.conversationId, text: '再来' });
  await callTool(sender, 'conversation_send', { text: '做点事', conversationId: b.conversationId });
  const turns = () => host.store.conversationTurns(a.conversationId).length;
  const before = turns();
  codex.latest.end('interrupted');
  await waitFor(() => sentItems(a.conversationId)[0]?.status === 'interrupted');
  assert.equal(turns(), before);
});

test('a conversation starts a new project with what it needs to know, its folder made for it', async () => {
  const a = await open('claude', 'a', '开始');
  const sender = claude.latest;
  const folder = join(directory.path, 'projects', '新服务');
  assert.equal(existsSync(folder), false);
  const sent = await callTool(sender, 'conversation_send', { text: '写一个接口服务，要求如下……', project: folder, title: '新服务', agent: 'codex' });
  assert.equal(sent.isError, false, sent.text);
  assert.equal(existsSync(folder), true);
  const created = host.store.conversations().find(entry => entry.title === '新服务')!;
  assert.deepEqual([created.kind, created.cwd, created.agent], ['project', folder, 'codex']);
  assert.equal(codex.latest.sent[0]?.text, '写一个接口服务，要求如下……');
  assert.equal(sentItems(a.conversationId).length, 1);
});

test('an answer over the limit says where it was cut, to the one who gets it and the one who sent it', async () => {
  const a = await open('claude', 'a', '开始');
  const sender = claude.latest;
  const b = await open('codex', 'b', '在运行');
  const receiver = codex.latest;
  await callTool(sender, 'conversation_send', { text: '要一段长文字', conversationId: b.conversationId });
  const long = '甲'.repeat(30_010);
  const replied = await callTool(receiver, 'conversation_reply', { text: long });
  assert.match(replied.text, /30,?010/);
  assert.match(replied.text, /30,?000/);
  const steered = await waitFor(() => sender.steered.find(input => input.text.startsWith('甲')));
  assert.match(steered.text, /30010 字/);
  assert.equal(steered.text.startsWith('甲'.repeat(30_000)), true);

  sender.end();
  // Work after that answer: the final answer goes too.
  receiver.emit({ type: 'item', nativeId: 'w', kind: 'command', status: 'completed', data: { command: 'make' } });
  receiver.emit({ type: 'item', nativeId: 'r', kind: 'assistant', status: 'completed', data: { text: '乙'.repeat(30_005) } });
  receiver.end();
  const final = await waitFor(() => sender.sent.find(input => input.text.startsWith('乙')));
  assert.match(final.text, /30005 字/);
  assert.equal(sentItems(a.conversationId)[0]?.status, 'completed');
});

test('a message and an answer carry files as attachments, and a file that cannot be read stops the message', async () => {
  await open('claude', 'a', '开始');
  const sender = claude.latest;
  const b = await open('codex', 'b', '在运行');
  const receiver = codex.latest;
  writeFileSync(join(project('a'), 'tool.ps1'), '甲乙丙丁的脚本');
  const missing = await callTool(sender, 'conversation_send', { text: '看附件', conversationId: b.conversationId, files: ['tool.ps1', 'nothing.bin'] });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /nothing\.bin.*Nothing was sent/);
  assert.equal(receiver.steered.length, 0);

  const sent = await callTool(sender, 'conversation_send', { text: '看附件', conversationId: b.conversationId, files: ['tool.ps1'] });
  assert.equal(sent.isError, false, sent.text);
  const got = receiver.steered.at(-1)!;
  assert.deepEqual(got.attachments.map(file => file.name), ['tool.ps1']);
  assert.notEqual(got.attachments[0]!.path, join(project('a'), 'tool.ps1'), '复制进附件库');
  assert.equal(readFileSync(got.attachments[0]!.path, 'utf8'), '甲乙丙丁的脚本');

  writeFileSync(join(project('b'), 'out.sav'), Buffer.from([1, 2, 3]));
  const replied = await callTool(receiver, 'conversation_reply', { text: '存档在附件里', files: [join(project('b'), 'out.sav')] });
  assert.equal(replied.isError, false, replied.text);
  const answer = await waitFor(() => sender.steered.find(input => input.text === '存档在附件里'));
  assert.deepEqual([...readFileSync(answer.attachments[0]!.path)], [1, 2, 3]);
});
