import assert from 'node:assert/strict';
import { type FSWatcher, mkdirSync, rmSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { Extension } from '../src/contracts/extensions.ts';
import { HostError } from '../src/contracts/errors.ts';
import { runOnThisKernel } from '../src/core/extension-modules.ts';
import { scan } from '../src/core/loader.ts';
import { connect, FakeDriver, ownerDevice, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let host: Host;

// An extension as a user would drop it into the data directory: TypeScript, with no imports.
const GREETER = `
export default {
  name: 'greeter',
  description: '打招呼',
  settings: [
    { key: 'greeting', label: '问候语', type: 'text', default: '你好' },
    { key: 'token', label: '令牌', type: 'secret' }
  ],
  setup(host: any) {
    host.method('greet', () => host.settings().greeting);
    host.method('ping', (_params: unknown, context: any) => { host.push({ connectionId: context.connectionId }, 'pong', { n: 1 }); return null; });
    host.method('announce', () => { host.notify({ title: '有新消息' }); return null; });
    host.method('confirm', (params: any) => host.ask(params.conversationId, { title: '继续吗', confirm: '要继续吗？' }));
    host.method('refuse', () => { throw Object.assign(new Error('正忙'), { code: 'busy' }); });
    host.tool({ name: 'greeter_hello', description: 'Says hello.', inputSchema: { type: 'object', properties: {} }, call: async () => 'hello' });
  }
};
`;

beforeEach(() => {
  directory = temporaryDirectory();
  mkdirSync(join(directory.path, 'extensions'));
  writeFileSync(join(directory.path, 'extensions', 'greeter.ts'), GREETER);
  writeFileSync(join(directory.path, 'extensions', 'broken.ts'), 'export default {\n');
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const builtIn: Extension = { name: 'greeter', setup: host => host.method('builtIn', () => 'built-in') };

/// What `call` answers once it answers `expected`, within a few seconds.
async function eventually(call: () => Promise<unknown>, expected: unknown): Promise<void> {
  const deadline = Date.now() + 5_000;
  let last: unknown;
  for (;;) {
    last = await call().catch(error => (error as { code?: string }).code);
    if (last === expected) return;
    if (Date.now() > deadline) assert.fail(`等了 5 秒仍是 ${String(last)}，不是 ${String(expected)}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/// Returns once file changes reach this process's watchers. macOS tells all of them through one
/// stream, made again a moment after each new watcher, and never tells what changed before: a
/// watcher of the test's own, on a folder of its own, hears a file written there until it does, and
/// the stream it hears through covers the Host's watcher too. Closing it makes the stream again, so
/// it stays until the test is done.
async function watching(): Promise<{ close(): void }> {
  const folder = temporaryDirectory();
  let poke: NodeJS.Timeout | undefined;
  const watcher = await new Promise<FSWatcher>(resolve => {
    const created = watch(folder.path, () => resolve(created));
    poke = setInterval(() => writeFileSync(join(folder.path, 'probe'), ''), 50);
  });
  clearInterval(poke);
  return { close: () => { watcher.close(); folder.remove(); } };
}

test('an extension dropped into the data directory replaces a built-in one, and a broken one only reports why', async () => {
  host = await testHost(directory.path, [new FakeDriver()], [builtIn]);
  const client = await connect(host.port);
  assert.equal(await client.call('greeter.greet'), '你好');
  await assert.rejects(client.call('greeter.builtIn'), { code: 'unknown_method' }, '同名的本地扩展替换内置的');
  const { extensions } = await client.call('extensions.list');
  const broken = extensions.find((entry: { name: string }) => entry.name === 'broken');
  assert.equal(broken.loaded, false);
  assert.ok(broken.error, '导入失败的原因');
  assert.equal(extensions.find((entry: { name: string }) => entry.name === 'greeter').source, 'local');
});

test('settings follow what the extension declares; only the owner changes them, and secrets never come back', async () => {
  host = await testHost(directory.path, [new FakeDriver()]);
  const owner = await connect(host.port);
  await owner.call('extensions.configure', { name: 'greeter', values: { greeting: '早上好', token: 'sk-hidden' } });
  assert.equal(await owner.call('greeter.greet'), '早上好');
  const listed = JSON.stringify(await owner.call('extensions.list'));
  assert.ok(!listed.includes('sk-hidden'));
  assert.match(listed, /"key":"token"[^}]*"value":true/);
  await assert.rejects(owner.call('extensions.configure', { name: 'greeter', values: { greeting: 3 } }), { code: 'invalid' });
  const phone = await connect(host.port, await ownerDevice(host));
  await phone.call('extensions.configure', { name: 'greeter', values: { greeting: null } });
  assert.equal(await phone.call('greeter.greet'), '你好', '恢复默认');
});

test('an extension is turned off and on while the Host runs, and stays off across a restart', async () => {
  host = await testHost(directory.path, [new FakeDriver()]);
  const owner = await connect(host.port);
  await owner.call('extensions.disable', { name: 'greeter' });
  await assert.rejects(owner.call('greeter.greet'), { code: 'unknown_method' });
  assert.ok(!host.extensions.tools.has('greeter_hello'), '工具一起撤下');
  await host.close();
  host = await testHost(directory.path, [new FakeDriver()]);
  const again = await connect(host.port);
  await assert.rejects(again.call('greeter.greet'), { code: 'unknown_method' }, '重启后仍停用');
  await again.call('extensions.enable', { name: 'greeter' });
  assert.equal(await again.call('greeter.greet'), '你好');
  assert.ok(host.extensions.tools.has('greeter_hello'));
});

test('an extension pushes to apps, notifies all of them, asks the user, and its error codes reach the app', async () => {
  const driver = new FakeDriver();
  host = await testHost(directory.path, [driver]);
  const first = await connect(host.port);
  const second = await connect(host.port);
  await first.call('greeter.ping');
  await waitFor(() => first.pushed.find(message => message.type === 'extension' && message.event === 'pong'));
  assert.ok(!second.pushed.some(message => message.event === 'pong'), '只推给调用的连接');
  await first.call('greeter.announce');
  await waitFor(() => second.pushed.find(message => message.event === 'notification' && message.data.title === '有新消息'));
  await assert.rejects(first.call('greeter.refuse'), { code: 'busy' });

  const sent = await host.service.send({ requestId: 'r', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '开始' });
  driver.latest.end();
  const answer = first.call('greeter.confirm', { conversationId: sent.conversationId });
  const request = await waitFor(() => host.store.pendingRequests(sent.conversationId)[0]);
  assert.equal(request.data.request, 'permission');
  await second.call('request.respond', { itemId: request.id, answer: { decision: 'allow' } });
  assert.deepEqual(await answer, { decision: 'allow' });

  const unanswered = first.call('greeter.confirm', { conversationId: sent.conversationId });
  await waitFor(() => host.store.pendingRequests(sent.conversationId)[0]);
  await host.service.delete(sent.conversationId);
  assert.equal(await unanswered, null, '对话删除后提问得到 null');
});

test('local extensions added, edited and removed while the Host runs come, change and go, and apps hear the methods', async () => {
  host = await testHost(directory.path, [new FakeDriver()], [builtIn]);
  const client = await connect(host.port);
  const watcher = await watching();
  try {
    const folder = join(directory.path, 'extensions', 'counter');
    mkdirSync(folder);
    writeFileSync(join(folder, 'word.ts'), "export const word: string = '一';\n");
    writeFileSync(join(folder, 'index.ts'), "import { word } from './word.ts';\nexport default { name: 'counter', setup(host: any) { host.method('word', () => word); } };\n");
    await eventually(() => client.call('counter.word'), '一');
    assert.ok(client.pushed.some(message => message.type === 'host' && message.methods.includes('counter.word')));
    writeFileSync(join(folder, 'word.ts'), "export const word: string = '二';\n");
    await eventually(() => client.call('counter.word'), '二');
    rmSync(join(directory.path, 'extensions', 'greeter.ts'));
    await eventually(() => client.call('greeter.builtIn'), 'built-in');
    rmSync(folder, { recursive: true });
    await eventually(() => client.call('counter.word'), 'unknown_method');
    assert.equal(await client.call('greeter.builtIn'), 'built-in', '别的扩展照常');
  } finally {
    watcher.close();
  }
});

test('extensions of another version run on this kernel, only changed ones load again, and a swap that fails goes back', async () => {
  host = await testHost(directory.path, [new FakeDriver()]);
  const source = join(directory.path, 'v2', 'src');
  mkdirSync(join(source, 'contracts'), { recursive: true });
  // That version's own HostError: the kernel's is the one its extensions get.
  writeFileSync(join(source, 'contracts', 'errors.ts'), 'export class HostError extends Error {}\n');
  const extension = (name: string, body: string) => {
    mkdirSync(join(source, 'extensions', name), { recursive: true });
    writeFileSync(join(source, 'extensions', name, 'index.ts'),
      `import { HostError } from '../../contracts/errors.ts';\nimport { busy } from '../shared/busy.ts';\nexport default { name: '${name}', setup(host: any) { ${body} } };\n`);
  };
  // Code the extensions share, in a folder that is no extension.
  const shared = (message: string) => {
    mkdirSync(join(source, 'extensions', 'shared'), { recursive: true });
    writeFileSync(join(source, 'extensions', 'shared', 'busy.ts'),
      `import { HostError } from '../../contracts/errors.ts';\nexport const busy = () => { throw new HostError('busy', '${message}'); };\n`);
  };
  shared('忙');
  extension('probe', "host.method('fail', () => { throw new HostError('busy', '忙'); }); host.method('shared', busy);");
  extension('steady', "host.method('same', () => 1);");
  runOnThisKernel(source);
  const call = (method: string) => async () => host.extensions.methods.get(method)!({}, { connectionId: '', user: { kind: 'user' } } as never);
  const first = await host.extensions.sync('built-in', scan(join(source, 'extensions'), 'built-in'));
  assert.deepEqual(first.replaced.sort(), ['probe', 'steady']);
  await assert.rejects(call('probe.fail'), HostError);
  await assert.rejects(call('probe.shared'), HostError, '共用代码用的也是内核的 HostError');
  const steady = host.extensions.methods.get('steady.same');

  extension('probe', "host.method('fail', () => 2); throw new Error('坏了');");
  const second = await host.extensions.sync('built-in', scan(join(source, 'extensions'), 'built-in'));
  assert.deepEqual(second.replaced, ['probe'], '没变的扩展不重新加载');
  assert.deepEqual(second.failed, ['probe']);
  await second.revert();
  await assert.rejects(call('probe.fail'), HostError, '换回原来的');
  assert.equal(host.extensions.methods.get('steady.same'), steady);

  extension('probe', "host.method('fail', () => { throw new HostError('busy', '忙'); }); host.method('shared', busy);");
  shared('还在忙');
  const third = await host.extensions.sync('built-in', scan(join(source, 'extensions'), 'built-in'));
  assert.deepEqual(third.replaced.sort(), ['probe', 'steady'], '共用代码变了，内置扩展都重新加载');
  await assert.rejects(call('probe.shared'), { message: '还在忙' });
});
