import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { callTool, FakeDriver, temporaryDirectory, testHost, upload, waitFor } from './helpers.ts';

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

  receiver.backgroundWork = true;
  receiver.emit({ type: 'item', nativeId: 'r1', kind: 'assistant', status: 'completed', data: { text: '构建在后台跑' } });
  receiver.end();
  await waitFor(() => sender.sent.length === 2);
  assert.equal(sender.sent[1]?.text, '构建在后台跑');
  assert.match(sender.sent[1]?.context[0] ?? '', /comes to you as another message/);
  sender.end();

  receiver.backgroundWork = false;
  receiver.emit({ type: 'turnStarted' });
  await waitFor(() => host.store.latestTurn(created.id)?.status === 'running');
  receiver.emit({ type: 'item', nativeId: 'r2', kind: 'assistant', status: 'completed', data: { text: '构建好了' } });
  receiver.end();
  await waitFor(() => sender.sent.length === 3);
  assert.equal(sender.sent[2]?.text, '构建好了');
  assert.match(sender.sent[2]?.context[0] ?? '', /It waits for no answer: go on with your work, and send it another message only if/);
  sender.end();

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
  assert.equal(listed.this.conversationId, a.conversationId);
  assert.deepEqual(listed.projects.map((entry: { name: string }) => entry.name), ['a', 'b']);
  assert.equal(listed.projects[0].conversations[0].this, true);
  assert.deepEqual([listed.projects[1].count, listed.projects[1].conversations], [1, undefined]);
  const queried = JSON.parse((await callTool(sender, 'project_conversations', { query: '之前的工作' })).text);
  assert.deepEqual(queried.projects.map((entry: { name: string }) => entry.name), ['b']);
  assert.equal(queried.projects[0].conversations[0].conversationId, b.conversationId);
  const { agents } = JSON.parse((await callTool(sender, 'project_conversations', { agents: true })).text);
  assert.deepEqual(agents.map((entry: { agent: string }) => entry.agent), ['claude', 'codex']);
  assert.equal((await callTool(sender, 'conversation_send', { text: 'x', project: join(directory.path, 'chats', 'x') })).isError, true, '聊天自己的文件夹不是项目');
  assert.equal((await callTool(sender, 'conversation_send', { text: 'x', project: '../外面' })).isError, true);
  assert.equal((await callTool(sender, 'conversation_send', { text: 'x', conversationId: a.conversationId })).isError, true);

  const sent = await callTool(sender, 'conversation_send', { text: '接口改了，请配合', project: project('b'), title: '配合接口', agent: 'claude' });
  assert.equal(sent.isError, false);
  const receiver = claude.latest;
  assert.notEqual(receiver, sender);
  const created = host.store.conversations().find(entry => entry.title === '配合接口')!;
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

  sender.end();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(receiver.sent.length, 1);
});

test('a message and an answer carry files as attachments, and a file that cannot be read stops the message', async () => {
  const a = await open('claude', 'a', '开始');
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
  sender.end();
  await waitFor(() => host.store.conversation(a.conversationId)?.status === 'idle');
  await host.service.delete(a.conversationId);
  const unsent = await callTool(receiver, 'conversation_reply', { text: '再一份', files: [join(project('b'), 'out.sav')] });
  assert.equal(unsent.isError, true, unsent.text);
});

// 20 test logs went whole into a coordinator's context, 110,000 bytes read again by every later
// call (2026-12-12).
test('long text files another conversation sends go by their path and first lines, the user\'s as they are', async () => {
  const a = await open('claude', 'a', '开始');
  const sender = claude.latest;
  const b = await open('codex', 'b', '在运行');
  const receiver = codex.latest;
  const file = (name: string, content: string | Buffer) => { writeFileSync(join(project('a'), name), content); return name; };
  const long = `第一行\n${'x'.repeat(5_000)}\n最后一行`;
  const files = [
    file('long.log', long), file('wide.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(long, 'utf16le')])), file('save.bin', Buffer.alloc(9_000)),
    ...Array.from({ length: 6 }, (_, index) => file(`short-${index}.txt`, 'y'.repeat(3_500)))
  ];
  await callTool(sender, 'conversation_send', { text: '看附件', to: b.conversationId, files });
  const got = receiver.steered.at(-1)!;
  assert.deepEqual(got.attachments.map(entry => entry.name), ['save.bin', 'short-0.txt', 'short-1.txt', 'short-2.txt', 'short-3.txt']);
  const note = got.context.find(text => text.includes('long.log'))!;
  assert.ok(note.length < 4_000, String(note.length));
  for (const name of ['long.log', 'wide.txt', 'short-4.txt', 'short-5.txt']) assert.ok(note.includes(`- ${name} (`), name);
  assert.equal(note.split('第一行').length, 3);
  assert.equal(note.includes('最后一行'), false);
  assert.equal(readFileSync(/- long\.log .*, at (.+)/.exec(note)![1]!, 'utf8'), long, '按所给的位置读得到全文');

  const mine = await upload(host.port, 'mine.log', 'text/plain', long);
  await host.service.send({ requestId: 'mine', from: { kind: 'user' }, conversationId: a.conversationId, text: '我的', attachmentIds: [mine.id] });
  const own = await waitFor(() => [...sender.steered, ...sender.sent].find(input => input.text === '我的'));
  assert.deepEqual([own.attachments.map(entry => entry.name), own.context.some(text => text.includes('mine.log'))], [['mine.log'], false]);
});
