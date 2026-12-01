import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { startHost, type Host } from '../src/app.ts';
import { packageVersion } from '../src/server/version.ts';
import { svgProblem } from '../src/extensions/files/own-icon.ts';
import { files } from '../src/extensions/files/index.ts';
import { callTool, connect, FakeDriver, temporaryDirectory, testConfig, testHost, waitFor } from './helpers.ts';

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

test('a client lists what an agent made in the working directory and downloads it in pieces', async () => {
  const sent = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '画一张图' });
  const cwd = host.store.conversation(sent.conversationId)!.cwd;
  const image = Buffer.alloc(1024 * 1024 + 10, 7);
  writeFileSync(join(cwd, 'outputs', 'chart.png'), image);
  mkdirSync(join(cwd, 'outputs', 'drafts'));
  writeFileSync(join(cwd, 'outputs', '.hidden'), 'x');
  writeFileSync(join(outside.path, 'secret.txt'), 'secret');
  symlinkSync(join(outside.path, 'secret.txt'), join(cwd, 'outputs', 'link.txt'));
  const client = await connect(host.port);

  const listing = await client.call('files.list', { conversationId: sent.conversationId, path: 'outputs' });
  assert.deepEqual(listing.entries.map((entry: { path: string; kind: string }) => [entry.path, entry.kind]), [
    ['outputs/drafts', 'folder'], ['outputs/chart.png', 'file']
  ], '隐藏文件与符号链接不列出');

  const first = await client.call('files.read', { conversationId: sent.conversationId, path: 'outputs/chart.png' });
  assert.deepEqual([first.mimeType, first.size, first.nextOffset], ['image/png', image.length, 1024 * 1024]);
  const rest = await client.call('files.read', { path: join(cwd, 'outputs', 'chart.png'), conversationId: sent.conversationId, offset: first.nextOffset });
  assert.equal(rest.nextOffset, null);
  assert.ok(Buffer.concat([Buffer.from(first.data, 'base64'), Buffer.from(rest.data, 'base64')]).equals(image));

  await assert.rejects(client.call('files.read', { conversationId: sent.conversationId, path: 'outputs/link.txt' }), { code: 'forbidden' });
  await assert.rejects(client.call('files.read', { conversationId: sent.conversationId, path: join(outside.path, 'secret.txt') }), { code: 'forbidden' });
  await assert.rejects(client.call('files.list', { conversationId: sent.conversationId, path: relative(cwd, outside.path) }), { code: 'forbidden' });
  await assert.rejects(client.call('files.read', { conversationId: sent.conversationId, path: 'outputs/missing.png' }), { code: 'not_found' });

  // An answer that named it from inside `outputs/`, where the chat's deliverables go.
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
  // Two devices save what they both read at the same moment: one is written, the other hears it changed.
  const both = await Promise.allSettled(['手机', 'Mac'].map(text =>
    client.call('files.write', { conversationId, path: 'notes.md', data: base64(text), baseSha256: hash('覆盖') })));
  assert.deepEqual(both.map(result => result.status).sort(), ['fulfilled', 'rejected']);

  await assert.rejects(client.call('files.write', { conversationId, path: 'link.txt', data: base64('x') }), { code: 'forbidden' });
  assert.equal(readFileSync(join(outside.path, 'secret.txt'), 'utf8'), 'secret');
  await assert.rejects(client.call('files.write', { conversationId, path: 'missing.md', data: base64('x') }), { code: 'not_found' });
});

test('a project’s files are found by name for mentioning, ignored and build folders left out', async () => {
  const project = join(directory.path, 'project');
  for (const folder of ['src/agents', 'node_modules/left', '.hidden', 'notes']) mkdirSync(join(project, folder), { recursive: true });
  for (const file of ['README.md', 'src/app.ts', 'src/agents/claude.ts', 'src/agents/codex.ts', 'node_modules/left/index.js', '.hidden/secret.md', 'notes/claude-notes.md']) {
    writeFileSync(join(project, file), 'x');
  }
  const client = await connect(host.port);
  const search = async (query: string, cwd = project) =>
    (await client.call('files.search', { cwd, query })).entries.map((entry: { path: string; kind: string }) => `${entry.kind === 'folder' ? 'folder ' : ''}${entry.path}`);

  assert.deepEqual(await search('clau'), ['notes/claude-notes.md', 'src/agents/claude.ts'], '同样是名字开头，浅的在前');
  assert.deepEqual(await search('agents'), ['folder src/agents', 'src/agents/codex.ts', 'src/agents/claude.ts'], '名字相符的在路径相符的前面，短的在前');
  assert.deepEqual(await search(''), ['folder notes', 'folder src', 'README.md'], '没有输入时列出顶层，文件夹在前');
  assert.deepEqual(await search('src/'), ['folder src/agents', 'src/app.ts', 'src/agents/codex.ts', 'src/agents/claude.ts']);
  assert.deepEqual(await search('agcl'), ['src/agents/claude.ts'], '字母按顺序出现也算');
  assert.deepEqual(await search('index'), [], '依赖与隐藏文件夹不进');

  const repository = join(directory.path, 'repository');
  mkdirSync(join(repository, 'out'), { recursive: true });
  for (const file of ['main.swift', 'notes.md', 'out/build.log']) writeFileSync(join(repository, file), 'x');
  writeFileSync(join(repository, '.gitignore'), 'out/\n');
  execFileSync('git', ['init', '-q'], { cwd: repository });
  assert.deepEqual(await search('', repository), ['.gitignore', 'main.swift', 'notes.md'], 'git 忽略的不进，未跟踪的也在');

  await assert.rejects(client.call('files.search', { cwd: outside.path, query: 'x' }), { code: 'forbidden' });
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

test('a project’s own mark is found among its pictures, others’ marks, drafts and screenshots left out', async () => {
  const project = join(directory.path, 'glow-app');
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(join(project, path, '..'), { recursive: true });
    writeFileSync(join(project, path), content);
  };
  const svg = (box = '0 0 24 24') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}"><path fill="currentColor" d="M2 2h20v20H2z"/></svg>`;
  write('README.md', '<p align="center"><img src="docs/brand/glow.svg" width="96"></p>\n\n# Glow\n\n![Demo](screenshots/demo.png)\n');
  write('docs/brand/glow.svg', svg());
  write('public/icons/glow-app.png', png(256, 256, 6));
  write('references/other-app/logo.svg', svg());
  write('node_modules/some-package/logo.svg', svg());
  write('public/vite.svg', svg());
  write('public/waffo-logo.svg', svg());
  write('design/logo-concept.svg', svg());
  write('screenshots/demo.png', png(1280, 800, 6));
  write('logo-wide.svg', svg('0 0 600 100'));
  write('icon.png', png(512, 512, 2));
  const client = await connect(host.port);

  const found = await client.call('files.icon', { cwd: project });
  assert.deepEqual(found.candidates.map((icon: { path: string }) => relative(realpathSync(project), icon.path)), ['docs/brand/glow.svg', 'public/icons/glow-app.png'],
    'README 里的标志在前，以项目命名的图其次；参考、依赖、框架与第三方的标志、草稿、截图、横幅和不透明的图都不选');
  assert.equal(found.candidates[0].mimeType, 'image/svg+xml');
  assert.deepEqual((await client.call('files.icon', { cwd: homedir() })).candidates, [], '个人目录不是项目');
  client.socket.close();
});

test('an Xcode project’s app icon is found a few folders down, and a picture named for the name the apps give the project is its own', async () => {
  const project = join(directory.path, 'VODOnePlayer');
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(join(project, path, '..'), { recursive: true });
    writeFileSync(join(project, path), content);
  };
  write('Apps/Mac/Assets.xcassets/AppIcon.appiconset/icon-128@1x.png', png(128, 128, 6));
  write('Apps/Mac/Assets.xcassets/AppIcon.appiconset/icon-512@2x.png', Buffer.concat([png(1024, 1024, 6), Buffer.alloc(64)]));
  write('Apps/Mobile/Assets.xcassets/AppIcon.appiconset/AppIcon.png', png(180, 180, 2));
  write('docs/mopu-mark.svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M2 2h20v20H2z"/></svg>');
  const client = await connect(host.port);
  const found = async (name?: string) => (await client.call('files.icon', { cwd: project, name })).candidates
    .map((icon: { path: string }) => relative(realpathSync(project), icon.path));

  const icons = ['Apps/Mac/Assets.xcassets/AppIcon.appiconset/icon-512@2x.png', 'Apps/Mobile/Assets.xcassets/AppIcon.appiconset/AppIcon.png'];
  assert.deepEqual(await found(), icons, '每套 App 图标只取最大的一张，手机的不透明也算；以别的名字命名的图不选');
  assert.deepEqual(await found('mopu'), ['docs/mopu-mark.svg', ...icons], '以 App 里的项目名命名的图是项目自己的');
  client.socket.close();
});

test('an icon an agent sets is drawn by an app first: set and shown as drawn when it draws, sent back with why when it does not', async () => {
  const project = join(directory.path, 'Glow');
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(join(project, path, '..'), { recursive: true });
    writeFileSync(join(project, path), content);
  };
  const mark = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="currentColor" d="M2 2h20L2 22z"/></svg>';
  write('README.md', '# Glow\n\n![logo](docs/logo.svg)\n');
  write('docs/logo.svg', mark);
  write('.orzen/icon-drafts/concept-a.svg', mark);
  write('.orzen/icon-drafts/plate.svg', '<svg viewBox="0 0 24 24"><path d="M0 0h24v24H0z"/><path fill="#fff" d="M1 1h4v4H1z"/></svg>');
  const { conversationId } = await host.service.send({ requestId: 'icon', from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: project }, text: '做个图标' });
  const session = await waitFor(() => driver.sessions.find(entry => entry.options.conversationId === conversationId));
  const call = (path: string) => callTool(session, 'set_project_icon', { path });
  const own = join(realpathSync(project), '.orzen/icon.svg');

  // No app is open: it is set, unchecked.
  const unchecked = await call('docs/logo.svg');
  assert.equal(unchecked.isError, false);
  assert.match(unchecked.text, /No OrZen app was open/);
  rmSync(own);

  // An app answers as it draws: the plate it refuses, the mark it draws.
  const app = await connect(host.port);
  const pushed: unknown[] = [];
  app.socket.on('message', raw => {
    const message = JSON.parse(String(raw));
    if (message.type !== 'extension') return;
    pushed.push([message.name, message.event]);
    if (message.event !== 'checkIcon') return;
    const svg = Buffer.from(message.data.svg, 'base64').toString();
    void app.call('files.iconChecked', svg.includes('#fff')
      ? { id: message.data.id, drawn: false, reason: 'the shapes on it come within a tenth of its width of its edge' }
      : { id: message.data.id, drawn: true, mask: Buffer.from('png').toString('base64') });
  });
  const refused = await call('.orzen/icon-drafts/plate.svg');
  assert.equal(refused.isError, true);
  assert.match(refused.text, /Not set: .*within a tenth of its width.*ask whether to change it/);
  assert.equal(existsSync(own), false, '画不出来就不设');

  await app.call('files.icon', { cwd: project });
  const drawn = await call('.orzen/icon-drafts/concept-a.svg');
  assert.equal(drawn.isError, false);
  assert.match(drawn.text, /This is how it draws, white being the mark: .*\.orzen\/icon-mark\.png/);
  assert.equal(readFileSync(join(realpathSync(project), '.orzen/icon-mark.png'), 'utf8'), 'png');
  const found = await app.call('files.icon', { cwd: project });
  assert.deepEqual(found.candidates.map((icon: { path: string }) => relative(realpathSync(project), icon.path)), ['.orzen/icon.svg', 'docs/logo.svg'], '设好的图标排第一，保留的结果也跟着变');
  await waitFor(() => pushed.some(entry => JSON.stringify(entry) === '["files","iconChanged"]'));
  app.socket.close();
});

test('an SVG the apps could not draw is sent back with what to fix', () => {
  const svg = (inner: string, box = '0 0 24 24') => `<svg viewBox="${box}">${inner}</svg>`;
  assert.equal(svgProblem(svg('<path d="M0 0h24z"/>')), null);
  assert.match(svgProblem('<html></html>')!, /not an SVG/);
  assert.match(svgProblem('<svg><path d="M0 0z"/></svg>')!, /viewBox/);
  assert.match(svgProblem(svg('<path d="M0 0z"/>', '0 0 100 20'))!, /square/);
  assert.match(svgProblem(svg('<text>A</text><path d="M0 0z"/>'))!, /<text>/);
  assert.match(svgProblem(svg(''))!, /no shapes/);
  assert.equal(svgProblem(svg('<rect x="4" y="4" width="16" height="16"/>')), null);
});

/// A PNG's signature and header, then its pixels' chunk: what the mark finder reads.
function png(width: number, height: number, color: number): Buffer {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'latin1');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header[24] = 8;
  header[25] = color;
  const pixels = Buffer.alloc(12);
  pixels.write('IDAT', 4, 'latin1');
  return Buffer.concat([header, pixels]);
}
