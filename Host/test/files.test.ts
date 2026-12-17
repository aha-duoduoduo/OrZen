import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { startHost, type Host } from '../src/app.ts';
import { packageVersion } from '../src/server/version.ts';
import { files } from '../src/extensions/files/index.ts';
import { connect, FakeDriver, temporaryDirectory, testConfig, testHost } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let outside: ReturnType<typeof temporaryDirectory>;
let host: Host;
let driver: FakeDriver;

beforeEach(async () => {
  directory = temporaryDirectory();
  outside = temporaryDirectory();
  driver = new FakeDriver();
  host = await testHost(directory.path, [driver], [files({ iconCheckMs: 300 })]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
  outside.remove();
});

test('a client reads what an agent made in the working directory in pieces and cannot escape it', async () => {
  const sent = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '画一张图' });
  const cwd = host.store.conversation(sent.conversationId)!.cwd;
  const image = Buffer.alloc(1024 * 1024 + 10, 7);
  writeFileSync(join(cwd, 'outputs', 'chart.png'), image);
  writeFileSync(join(outside.path, 'secret.txt'), 'secret');
  symlinkSync(join(outside.path, 'secret.txt'), join(cwd, 'outputs', 'link.txt'));
  const client = await connect(host.port);

  const first = await client.call('files.read', { conversationId: sent.conversationId, path: 'outputs/chart.png' });
  assert.deepEqual([first.mimeType, first.size, first.nextOffset], ['image/png', image.length, 1024 * 1024]);
  const rest = await client.call('files.read', { path: join(cwd, 'outputs', 'chart.png'), conversationId: sent.conversationId, offset: first.nextOffset });
  assert.equal(rest.nextOffset, null);
  assert.ok(Buffer.concat([Buffer.from(first.data, 'base64'), Buffer.from(rest.data, 'base64')]).equals(image));

  await assert.rejects(client.call('files.read', { conversationId: sent.conversationId, path: 'outputs/link.txt' }), { code: 'forbidden' });
  await assert.rejects(client.call('files.read', { conversationId: sent.conversationId, path: join(outside.path, 'secret.txt') }), { code: 'forbidden' });
  await assert.rejects(client.call('files.read', { conversationId: sent.conversationId, path: 'outputs/missing.png' }), { code: 'not_found' });

  const named = await client.call('files.read', { conversationId: sent.conversationId, path: 'chart.png' });
  assert.equal(named.size, image.length, '相对 outputs 的路径也能读到');
  writeFileSync(join(cwd, 'chart.png'), 'in the folder');
  assert.equal((await client.call('files.read', { conversationId: sent.conversationId, path: 'chart.png' })).size, 13, '工作目录里有同名文件时先读它');
  writeFileSync(join(cwd, 'top.txt'), 'top');
  await assert.rejects(client.call('files.read', { conversationId: sent.conversationId, path: '../top.txt' }), '不出 outputs 去找');
});

test('a file shown on a card is changed whole, unless it changed since it was read, and stays where it may be reached', async () => {
  const sent = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '写点东西' });
  const conversationId = sent.conversationId;
  const cwd = host.store.conversation(conversationId)!.cwd;
  const path = join(cwd, 'notes.md');
  writeFileSync(path, '旧内容');
  chmodSync(path, 0o640);
  writeFileSync(join(outside.path, 'secret.txt'), 'secret');
  symlinkSync(join(outside.path, 'secret.txt'), join(cwd, 'link.txt'));
  const client = await connect(host.port);
  const base64 = (text: string) => Buffer.from(text).toString('base64');
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');

  const written = await client.call('files.write', { conversationId, path: 'notes.md', data: base64('新内容'), baseSha256: hash('旧内容') });
  assert.deepEqual(written, { size: 9, sha256: hash('新内容') });
  assert.equal(readFileSync(path, 'utf8'), '新内容');
  assert.equal(statSync(path).mode & 0o777, 0o640, '权限不变');
  assert.ok(!readdirSync(cwd).some(name => name.endsWith('.part')), '不留下临时文件');

  await assert.rejects(client.call('files.write', { conversationId, path: 'notes.md', data: base64('晚了'), baseSha256: hash('旧内容') }), { code: 'conflict' });
  assert.equal(readFileSync(path, 'utf8'), '新内容');
  await client.call('files.write', { conversationId, path: 'notes.md', data: base64('覆盖') });
  assert.equal(readFileSync(path, 'utf8'), '覆盖');
  const both = await Promise.allSettled(['手机', 'Mac'].map(text =>
    client.call('files.write', { conversationId, path: 'notes.md', data: base64(text), baseSha256: hash('覆盖') })));
  assert.deepEqual(both.map(result => result.status).sort(), ['fulfilled', 'rejected']);

  await assert.rejects(client.call('files.write', { conversationId, path: 'link.txt', data: base64('x') }), { code: 'forbidden' });
  assert.equal(readFileSync(join(outside.path, 'secret.txt'), 'utf8'), 'secret');
  await assert.rejects(client.call('files.write', { conversationId, path: 'missing.md', data: base64('x') }), { code: 'not_found' });
});

test('projects kept outside home, as in the NAS image, can be browsed, searched and read', async () => {
  const projects = temporaryDirectory();
  const data = temporaryDirectory();
  const nas = await startHost({
    config: { ...testConfig(data.path), defaultDirectory: projects.path }, agents: [new FakeDriver()], extensions: [files()], log: () => undefined, version: packageVersion()
  });
  try {
    const app = join(projects.path, 'app');
    mkdirSync(join(app, 'src'), { recursive: true });
    writeFileSync(join(app, 'package.json'), '{}');
    writeFileSync(join(app, 'src', 'main.ts'), 'export {}');
    writeFileSync(join(outside.path, 'secret.txt'), 'secret');
    const client = await connect(nas.port);

    const top = await client.call('files.folders', {});
    assert.equal(top.parent, null, '默认工作目录之上不能再往上');
    assert.deepEqual(top.entries.map((entry: { name: string; isProject: boolean }) => [entry.name, entry.isProject]), [['app', true]]);
    const inner = await client.call('files.folders', { path: app });
    assert.equal(inner.parent, top.path);
    assert.ok((await client.call('files.folders', { path: homedir() })).entries, '个人目录照常可以浏览');

    const found = await client.call('files.search', { cwd: app, query: 'main' });
    assert.deepEqual(found.entries.map((entry: { path: string }) => entry.path), ['src/main.ts']);
    const sent = await nas.service.send({ requestId: 'n1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: app }, text: '看看' });
    const file = await client.call('files.read', { conversationId: sent.conversationId, path: 'src/main.ts' });
    assert.equal(Buffer.from(file.data, 'base64').toString(), 'export {}');

    await assert.rejects(client.call('files.folders', { path: outside.path }), { code: 'forbidden' });
    await assert.rejects(client.call('files.read', { conversationId: sent.conversationId, path: join(outside.path, 'secret.txt') }), { code: 'forbidden' });
  } finally {
    await nas.close();
    projects.remove();
    data.remove();
  }
});
