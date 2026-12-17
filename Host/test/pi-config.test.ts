import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { piConfig } from '../src/extensions/pi-config/index.ts';
import { FakeDriver, temporaryDirectory, testHost } from './helpers.ts';

process.env.PI_OFFLINE = '1';

let directory: ReturnType<typeof temporaryDirectory>;
let host: Host;
let folder: string;

beforeEach(async () => {
  directory = temporaryDirectory();
  folder = join(directory.path, 'pi');
  mkdirSync(join(folder, 'extensions', 'tool', 'lib'), { recursive: true });
  writeFileSync(join(folder, 'models.json'), JSON.stringify({ providers: { newapi: { apiKey: 'sk-secret', baseUrl: 'https://a', models: [{ id: 'm' }, { id: 'n' }] } }, other: 1 }));
  writeFileSync(join(folder, 'extensions', 'one.ts'), 'export default () => {};');
  writeFileSync(join(folder, 'extensions', 'one.ts.bak-v1'), 'old');
  writeFileSync(join(folder, 'extensions', 'orzen-model-prompts.ts'), 'own');
  writeFileSync(join(folder, 'extensions', 'tool', 'index.ts'), 'index');
  writeFileSync(join(folder, 'extensions', 'tool', 'lib', 'a.bin'), Buffer.from([0, 255, 1]));
  host = await testHost(join(directory.path, 'host'), [pi(folder)], [piConfig()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const pi = (folder: string) => Object.assign(new FakeDriver('pi'), { directory: async () => folder });

const call = (method: string, params: Record<string, unknown> = {}) => host.extensions.methods.get(`pi-config.${method}`)!(params, { connectionId: null, user: { kind: 'user' } }) as any;

test('lists what Pi has without giving keys away, leaving out what is the Host\'s own and backups', async () => {
  const { items, installed } = await call('list');
  assert.equal(installed, true);
  assert.deepEqual(items.map((item: { kind: string; name: string }) => `${item.kind}:${item.name}`), ['provider:newapi', 'extension:one.ts', 'extension:tool']);
  assert.equal(items[0].detail, '2 个模型');
  assert.ok(!JSON.stringify(items).includes('sk-secret'));
});

test('an item read from one machine and written to another comes out the same, and the rest of the file stays', async () => {
  const other = join(directory.path, 'other-pi');
  const second = await testHost(join(directory.path, 'second'), [pi(other)], [piConfig()]);
  const callSecond = (method: string, params: Record<string, unknown> = {}) => second.extensions.methods.get(`pi-config.${method}`)!(params, { connectionId: null, user: { kind: 'user' } }) as any;
  assert.deepEqual((await callSecond('list')).items, []);
  for (const [kind, name] of [['provider', 'newapi'], ['extension', 'one.ts'], ['extension', 'tool']]) {
    const { value } = await call('read', { kind, name });
    await callSecond('write', { kind, name, value });
  }
  const hashes = (items: { name: string; hash: string }[]) => Object.fromEntries(items.map(item => [item.name, item.hash]));
  assert.deepEqual(hashes((await callSecond('list')).items), hashes((await call('list')).items), '同样的内容，同样的标记');
  assert.deepEqual([...readFileSync(join(other, 'extensions', 'tool', 'lib', 'a.bin'))], [0, 255, 1]);
  assert.equal(statSync(join(other, 'models.json')).mode & 0o777, 0o600, '放密钥的文件只有所有者能读');

  writeFileSync(join(other, 'models.json'), JSON.stringify({ providers: { mine: { models: [] } }, keep: true }));
  await callSecond('write', { kind: 'provider', name: 'newapi', value: { models: [] } });
  const models = JSON.parse(readFileSync(join(other, 'models.json'), 'utf8'));
  assert.deepEqual(Object.keys(models.providers).sort(), ['mine', 'newapi']);
  assert.equal(models.keep, true, '别的内容不动');
  await callSecond('remove', { kind: 'provider', name: 'mine' });
  await callSecond('remove', { kind: 'extension', name: 'tool' });
  assert.ok(!existsSync(join(other, 'extensions', 'tool')));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(other, 'models.json'), 'utf8')).providers), ['newapi']);
  await second.close();
});

test('a written extension cannot reach outside its folder, and a bad name is refused', async () => {
  await assert.rejects(call('write', { kind: 'extension', name: 'bad', value: { files: [{ path: '../../escaped.ts', data: 'eA==' }] } }), /路径不对/);
  assert.ok(!existsSync(join(folder, 'escaped.ts')));
  assert.ok(!readdirSync(join(folder, 'extensions')).some(name => name.startsWith('.incoming') || name === 'bad'));
  await assert.rejects(call('read', { kind: 'extension', name: '../models.json' }), /名称不对/);
  await assert.rejects(call('read', { kind: 'other', name: 'x' }), /不认识/);
});

test('a provider rename that failed half way is done by the same rename again', async () => {
  writeFileSync(join(folder, 'models.json'), JSON.stringify({ providers: { newapi: { models: [{ id: 'm' }] } } }));
  writeFileSync(join(folder, 'settings.json'), '{ broken');
  await assert.rejects(call('renameProvider', { name: 'newapi', to: 'XAPI' }), /不是有效的 JSON/);
  writeFileSync(join(folder, 'settings.json'), JSON.stringify({ defaultProvider: 'newapi' }));
  await call('renameProvider', { name: 'newapi', to: 'XAPI' });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(folder, 'models.json'), 'utf8')).providers), ['XAPI']);
  assert.equal(JSON.parse(readFileSync(join(folder, 'settings.json'), 'utf8')).defaultProvider, 'XAPI');
});
