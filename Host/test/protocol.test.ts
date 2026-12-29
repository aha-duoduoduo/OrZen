import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { connect as dial } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, TOKEN, upload, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let driver: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = new FakeDriver();
  host = await testHost(directory.path, [driver]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

test('a client without the token is refused, and the health check needs none', async () => {
  await assert.rejects(connect(host.port, 'wrong'), /401/);
  const health = await (await fetch(`http://127.0.0.1:${host.port}/healthz`)).json() as Record<string, unknown>;
  assert.equal(health.status, 'ok');
  assert.equal(health.name, 'test-mac');
});

test('a watching client sees a conversation start, stream and finish, and its messages carry the client', async () => {
  const client = await connect(host.port);
  const hello = await client.call('hello', { client: 'iPhone 17' });
  assert.equal(hello.host.protocol, 1);
  assert.ok(hello.methods.includes('message.send'));
  assert.deepEqual((await client.call('sync', { since: 0 })).conversations, []);
  const sent = await client.call('message.send', { requestId: 'r1', create: { agent: 'fake', kind: 'chat' }, text: '你好' });
  await waitFor(() => driver.sessions[0]?.sent.length === 1);
  await client.call('conversation.watch', { id: sent.conversationId });
  const session = driver.latest;
  session.emit({ type: 'delta', nativeId: 'a1', kind: 'assistant', text: '你' });
  session.emit({ type: 'delta', nativeId: 'a1', kind: 'assistant', text: '好！' });
  session.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '你好！' } });
  session.end();
  const deltas = await waitFor(() => {
    const found = client.pushed.filter(message => message.type === 'delta');
    return found.length === 2 && found;
  });
  assert.deepEqual(deltas.map(delta => [delta.offset, delta.text]), [[0, '你'], [1, '好！']]);
  const finished = await waitFor(() => client.pushed.find(message =>
    message.type === 'changes' && message.turns.some((turn: { status: string }) => turn.status === 'completed')));
  assert.equal(finished.conversations[0].status, 'idle');
  assert.equal(finished.conversations[0].preview, '你好！');
  assert.deepEqual(finished.turns[0].from, { kind: 'user', client: 'iPhone 17' });
  client.socket.close();
});

// A preview cut through "𝕏" left half of it, which the apps' decoder refuses: they dropped every
// change of that conversation, and its turn looked running on the phone for good (2026-12-19).
test('text cut through a character that takes two code units still reaches the apps whole', async () => {
  const client = await connect(host.port);
  await client.call('sync', { since: 0 });
  const sent = await client.call('message.send', { requestId: 'r1', create: { agent: 'fake', kind: 'chat' }, text: '开始' });
  await waitFor(() => driver.sessions[0]?.sent.length === 1);
  await client.call('conversation.watch', { id: sent.conversationId });
  driver.latest.emit({ type: 'item', nativeId: 'a0', kind: 'assistant', status: 'completed', data: { text: 'c\ud835' } });
  driver.latest.emit({ type: 'item', nativeId: 'a2', kind: 'assistant', status: 'completed', data: { text: `${'a'.repeat(16 * 1024 - 1)}𝕏b` } });
  driver.latest.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: `${'a'.repeat(199)}𝕏b` } });
  driver.latest.end();
  await waitFor(() => client.pushed.some(message => message.type === 'changes' && message.turns.some((turn: { status: string }) => turn.status === 'completed')));
  const opened = await client.call('conversation.open', { id: sent.conversationId });
  const halves = (value: unknown, path: string): string[] =>
    typeof value === 'string' ? (value.isWellFormed() ? [] : [path])
      : value && typeof value === 'object' ? Object.entries(value).flatMap(([key, entry]) => halves(entry, `${path}.${key}`)) : [];
  assert.deepEqual(halves(client.pushed, 'pushed'), []);
  assert.deepEqual(halves(opened, 'opened'), []);
  assert.equal(opened.conversation.preview, 'a'.repeat(199));
  client.socket.close();
});

test('older history comes with the turns of its items', async () => {
  const client = await connect(host.port);
  await client.call('sync', { since: 0 });
  const sent = await client.call('message.send', { requestId: 'r1', create: { agent: 'fake', kind: 'chat' }, text: '开始' });
  await waitFor(() => driver.sessions[0]?.sent.length === 1);
  await client.call('conversation.watch', { id: sent.conversationId });
  driver.latest.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '好' } });
  driver.latest.end();
  await waitFor(() => client.pushed.some(message => message.type === 'changes' && message.turns.some((turn: { status: string }) => turn.status === 'completed')));
  const history = await client.call('conversation.history', { id: sent.conversationId, before: 1_000_000 });
  assert.deepEqual(history.items.map((item: { kind: string }) => item.kind), ['user', 'assistant']);
  assert.deepEqual(history.turns.map((turn: { id: string; status: string }) => [turn.id, turn.status]), [[sent.turnId, 'completed']]);
  client.socket.close();
});

test('a subagent that finished and works again is running until it reports again', async () => {
  const client = await connect(host.port);
  await client.call('sync', { since: 0 });
  const sent = await client.call('message.send', { requestId: 'r1', create: { agent: 'fake', kind: 'chat' }, text: '开始' });
  await waitFor(() => driver.sessions[0]?.sent.length === 1);
  await client.call('conversation.watch', { id: sent.conversationId });
  const session = driver.latest;
  const subagent = (status: string) => waitFor(() => client.pushed.flatMap(message => message.type === 'changes' ? message.items : [])
    .findLast((item: { nativeId: string; status: string }) => item.nativeId === 't1' && item.status === status));
  session.emit({ type: 'item', nativeId: 't1', kind: 'subagent', status: 'completed', data: { tool: 'Agent', description: '写网页', output: '一' } });
  const first = await subagent('completed');
  session.emit({ type: 'item', nativeId: 't1', kind: 'subagent', status: 'running', data: { background: true, progress: null } });
  assert.equal((await subagent('running')).completedAt, null);
  session.emit({ type: 'item', nativeId: 't1', kind: 'subagent', status: 'completed', data: { output: '二' } });
  await waitFor(() => client.pushed.flatMap(message => message.type === 'changes' ? message.items : [])
    .filter((item: { nativeId: string; status: string }) => item.nativeId === 't1' && item.status === 'completed').length === 2);
  const again = await subagent('completed');
  assert.ok(again.completedAt > first.completedAt);
  assert.equal(again.data.output, '二');
  client.socket.close();
});

// All 450 changes of a phone some days away were 1.7 MB in one answer, which a slow relay never got
// through before the connection was cut (2026-12-29).
test('a client long away gets what the conversation opens with, not all that changed', async () => {
  const first = await connect(host.port);
  await first.call('sync', { since: 0 });
  const sent = await first.call('message.send', { requestId: 'r0', create: { agent: 'fake', kind: 'chat' }, text: '开始' });
  await waitFor(() => driver.sessions[0]?.sent.length === 1);
  driver.latest.end();
  const { epoch } = await first.call('conversation.outline', { id: sent.conversationId });
  const opened = await first.call('conversation.open', { id: sent.conversationId });
  first.socket.close();
  const second = await connect(host.port);
  await second.call('sync', { since: 0 });
  for (let turn = 1; turn <= 6; turn += 1) {
    await second.call('message.send', { requestId: `r${turn}`, conversationId: sent.conversationId, text: `第 ${turn} 轮` });
    await waitFor(() => driver.sessions.reduce((total, session) => total + session.sent.length, 0) === turn + 1);
    for (let step = 0; step < 60; step += 1) driver.latest.emit({ type: 'item', nativeId: `s${turn}-${step}`, kind: 'command', status: 'completed', data: { command: 'x', output: '无' } });
    driver.latest.end();
  }
  const id = sent.conversationId, known = { epoch, since: opened.seq };
  await waitFor(async () => (await second.call('conversation.open', { id })).turns.every((turn: { status: string }) => turn.status === 'completed'));
  const late = await second.call('conversation.watch', { id, since: opened.seq, known });
  assert.equal(late.mode, 'window');
  const items = late.sections.flatMap((section: { items: { id: string }[] }) => section.items);
  assert.ok(items.length < 250, `${items.length} 条`);
  assert.equal(items.at(-1).data.command, 'x');
  const soon = await second.call('conversation.watch', { id, since: late.seq - 5, known: { epoch, since: late.seq - 5 } });
  assert.equal(soon.mode, 'delta');
  second.socket.close();
});

test('a client that reconnects receives only what changed while it was away', async () => {
  const first = await connect(host.port);
  await first.call('sync', { since: 0 });
  const sent = await first.call('message.send', { requestId: 'r1', create: { agent: 'fake', kind: 'chat' }, text: '开始' });
  await waitFor(() => driver.sessions[0]?.sent.length === 1);
  const opened = await first.call('conversation.watch', { id: sent.conversationId });
  first.socket.close();
  driver.latest.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '离线时的回答' } });
  driver.latest.end();
  const second = await connect(host.port);
  const reopened = await second.call('conversation.watch', { id: sent.conversationId, since: opened.seq });
  assert.equal(reopened.mode, 'delta');
  assert.deepEqual(reopened.items.map((item: { data: { text: string } }) => item.data.text), ['离线时的回答']);
  assert.equal(reopened.turns[0].status, 'completed');
  const caughtUp = (await second.call('sync', { since: opened.seq })).conversations[0];
  assert.equal(caughtUp.status, 'idle');
  assert.equal(caughtUp.preview, '离线时的回答', '补上的变化带着回答的开头，可以写进通知');
  const listed = (await second.call('sync', { since: 0, previews: false })).conversations[0];
  assert.equal('preview' in listed, false, '第一次同步可以不带回答的开头');
  second.socket.close();
});

test('long output is cut in pushes and fetched whole on demand; requests are answered by item', async () => {
  const client = await connect(host.port);
  const sent = await client.call('message.send', { requestId: 'r1', create: { agent: 'fake', kind: 'chat' }, text: '跑个命令' });
  await waitFor(() => driver.sessions[0]?.sent.length === 1);
  await client.call('conversation.watch', { id: sent.conversationId });
  const output = 'x'.repeat(40_000);
  driver.latest.emit({ type: 'item', nativeId: 'c1', kind: 'command', status: 'completed', data: { tool: 'Bash', input: {}, command: 'cat big', output } });
  const pushed = await waitFor(() => client.pushed.find(message => message.type === 'changes' && message.items.some((item: { kind: string }) => item.kind === 'command')));
  const item = pushed.items.find((entry: { kind: string }) => entry.kind === 'command');
  assert.deepEqual(item.truncated, ['output']);
  assert.ok(item.data.output.length < output.length);
  assert.equal((await client.call('item.get', { id: item.id })).item.data.output, output);
  let answered: unknown = null;
  driver.latest.emit({ type: 'request', nativeId: 'q', respond: answer => { answered = answer; }, data: { request: 'plan', plan: '先读再改' } });
  const request = await waitFor(() => client.pushed.flatMap(message => message.items ?? []).find((entry: { kind: string }) => entry.kind === 'request'));
  await client.call('request.respond', { itemId: request.id, answer: { decision: 'allow' } });
  assert.deepEqual(answered, { decision: 'allow' });
  client.socket.close();
});

test('an uploaded attachment travels with the message and can be downloaded', async () => {
  const attachment = await upload(host.port, '说明 文档.txt', 'text/plain', '附件内容');
  assert.equal(attachment.name, '说明 文档.txt');
  assert.equal(attachment.sha256.length, 64);
  const client = await connect(host.port);
  await client.call('message.send', { requestId: 'r1', create: { agent: 'fake', kind: 'chat' }, text: '看看附件', attachmentIds: [attachment.id] });
  await waitFor(() => driver.sessions[0]?.sent.length === 1);
  assert.equal(driver.latest.sent[0]?.attachments[0]?.name, '说明 文档.txt');
  const download = await fetch(`http://127.0.0.1:${host.port}/v2/attachments/${attachment.id}?token=${TOKEN}`);
  assert.equal(await download.text(), '附件内容');
  client.socket.close();
});

test('an attachment whose file is gone answers as missing, and the Host goes on', async () => {
  const attachment = await upload(host.port, 'a.png', 'image/png', 'png');
  rmSync(join(directory.path, 'attachments', attachment.id), { recursive: true, force: true });
  const download = await fetch(`http://127.0.0.1:${host.port}/v2/attachments/${attachment.id}?token=${TOKEN}`);
  assert.equal(download.status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${host.port}/healthz`)).status, 200);
});

test('errors are reported to the request that caused them', async () => {
  const client = await connect(host.port);
  await assert.rejects(client.call('message.send', { requestId: 'r1', create: { agent: 'missing', kind: 'chat' }, text: 'x' }), { code: 'not_found', message: /没有 missing/ });
  await assert.rejects(client.call('message.send', { requestId: 'r2', create: { agent: 'fake', kind: 'chat' }, text: ' ' }), { code: 'invalid' });
  await assert.rejects(client.call('no.such.method'), { code: 'unknown_method' });
  await assert.rejects(client.call('constructor'), { code: 'unknown_method' });
  client.socket.close();
});

test('an address that cannot be read, asked for or upgraded, is refused and the Host goes on', async () => {
  const raw = (head: string) => new Promise<string>(resolve => {
    const socket = dial(host.port, '127.0.0.1', () => socket.write(head));
    let said = '';
    socket.on('data', chunk => { said += chunk; });
    socket.on('close', () => resolve(said));
    socket.on('error', () => resolve(said));
  });
  assert.match(await raw('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'), /400/);
  assert.match(await raw('GET //[ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'), /400/);
  assert.equal((await fetch(`http://127.0.0.1:${host.port}/healthz`)).status, 200);
});

test('a change to a conversation with a field of the wrong type is refused, not taken as yes', async () => {
  const sent = await host.service.send({ requestId: 'u', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '开始' });
  driver.latest.end();
  const client = await connect(host.port);
  await assert.rejects(client.call('conversation.update', { id: sent.conversationId, archived: 'false' }), { code: 'invalid' });
  assert.equal(host.store.conversation(sent.conversationId)!.archivedAt, null);
  await client.call('conversation.update', { id: sent.conversationId, pinned: true, model: null });
  assert.ok(host.store.conversation(sent.conversationId)!.pinnedAt);
  client.socket.close();
});
