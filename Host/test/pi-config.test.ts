import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { piConfig } from '../src/extensions/pi-config/index.ts';
import { prompts } from '../src/extensions/prompts/index.ts';
import { offeredModel } from '../src/extensions/pi-config/models.ts';
import { FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

// Pi's catalog stays unread, as Pi itself leaves it offline.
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
  host = await testHost(join(directory.path, 'host'), [pi(folder)], [piConfig(), prompts()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

/// Pi as its adapter tells where its folder is.
const pi = (folder: string) => Object.assign(new FakeDriver('pi'), { directory: async () => folder });

const call = (method: string, params: Record<string, unknown> = {}) => host.extensions.methods.get(`pi-config.${method}`)!(params, { connectionId: null, user: { kind: 'user' } }) as any;
const prompt = (method: string, params: Record<string, unknown> = {}) => host.extensions.methods.get(`prompts.${method}`)!(params, { connectionId: null, user: { kind: 'user' } }) as any;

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

test('a provider\'s models are put in a new order, some left out and some added, the rest of it as it was', async () => {
  assert.deepEqual((await call('models', { name: 'newapi' })).models.map((model: { id: string }) => model.id), ['m', 'n']);
  const made = JSON.stringify({ id: 'o', name: 'O', reasoning: true, input: ['text', 'image'], contextWindow: 1_000_000 });
  await call('setModels', { name: 'newapi', models: ['o', 'n'], added: { o: made } });
  const written = JSON.parse(readFileSync(join(folder, 'models.json'), 'utf8'));
  assert.deepEqual(written.providers.newapi.models, [JSON.parse(made), { id: 'n' }]);
  assert.equal(JSON.stringify(written.providers.newapi.models[0]), made, '新模型照它做出来的样子写');
  assert.equal(written.providers.newapi.apiKey, 'sk-secret');
  assert.equal(written.other, 1);
  assert.deepEqual((await call('models', { name: 'newapi' })).models[0], { id: 'o', name: 'O', contextWindow: 1_000_000, maxTokens: null, reasoning: true, image: true });
  await assert.rejects(call('setModels', { name: 'newapi', models: ['m'] }), /没有 m/);
  await assert.rejects(call('setModels', { name: 'newapi', models: ['p'], added: { p: '{"id":"q"}' } }), /内容不对/);
});

test('the default model is written where Pi keeps it, beside its other settings', async () => {
  writeFileSync(join(folder, 'settings.json'), JSON.stringify({ defaultThinkingLevel: 'high', defaultProvider: 'x', defaultModel: 'y' }));
  await call('setDefault', { model: 'newapi/vendor/n' });
  assert.deepEqual(JSON.parse(readFileSync(join(folder, 'settings.json'), 'utf8')), { defaultThinkingLevel: 'high', defaultProvider: 'newapi', defaultModel: 'vendor/n' });
  await assert.rejects(call('setDefault', { model: 'n' }), /模型不对/);
});

test('a model added is made from what Pi\'s catalog says of it, as far as it holds for the protocol it is reached by', () => {
  const catalog = [
    { provider: 'opencode', id: 'glm', name: 'GLM (reseller)', api: 'openai-completions', reasoning: true, contextWindow: 1 },
    { provider: 'zai', id: 'glm', name: 'GLM', api: 'openai-completions', reasoning: true, input: ['text'], contextWindow: 1_000_000, maxTokens: 131072, thinkingLevelMap: { off: null }, compat: { thinkingFormat: 'zai' }, cost: { input: 1 } }
  ];
  const gateway = { api: 'openai-completions', baseUrl: 'https://gateway/v1', models: [{ id: 'old' }] };
  assert.deepEqual(JSON.parse(offeredModel('glm', undefined, gateway, catalog).entry), {
    id: 'glm', name: 'GLM', reasoning: true, input: ['text'], contextWindow: 1_000_000, maxTokens: 131072, thinkingLevelMap: { off: null }, compat: { thinkingFormat: 'zai' }
  }, '做模型的那家优先，价格不写');
  const claude = [{ provider: 'anthropic', id: 'claude', name: 'Claude', api: 'anthropic-messages', reasoning: true, contextWindow: 1_000_000, thinkingLevelMap: { max: 'max' }, compat: { forceAdaptiveThinking: true } }];
  assert.deepEqual(JSON.parse(offeredModel('claude', undefined, gateway, claude).entry), { id: 'claude', name: 'Claude', reasoning: true, contextWindow: 1_000_000 }, '换了协议，只留模型本身的');
  const both = { ...gateway, models: [{ id: 'old', api: 'anthropic-messages', baseUrl: 'https://gateway' }] };
  assert.deepEqual(JSON.parse(offeredModel('claude', undefined, both, claude).entry), {
    id: 'claude', name: 'Claude', api: 'anthropic-messages', baseUrl: 'https://gateway', reasoning: true, contextWindow: 1_000_000, thinkingLevelMap: { max: 'max' }, compat: { forceAdaptiveThinking: true }
  }, '同一提供方已有模型走这个协议，照它的接法');
  const resold = [{ provider: 'qwen-token-plan', id: 'flash', name: 'Flash', api: 'openai-completions', reasoning: true, compat: { thinkingFormat: 'qwen' } }];
  assert.deepEqual(JSON.parse(offeredModel('flash', undefined, gateway, resold).entry), { id: 'flash', name: 'Flash', reasoning: true }, '转售方的接法不照搬');
  const unknown = offeredModel('new', 'New One', gateway, []);
  assert.deepEqual([unknown.known, JSON.parse(unknown.entry)], [false, { id: 'new', name: 'New One' }]);
});

test('a model\'s name, window, output, thinking and images are changed where they are written, an emptied number left to Pi', async () => {
  writeFileSync(join(folder, 'models.json'), JSON.stringify({ providers: { newapi: { apiKey: 'k', models: [{ id: 'm', name: 'M', contextWindow: 1, maxTokens: 2, input: ['text', 'image'], reasoning: true, compat: { x: 1 } }] } } }));
  const made = JSON.stringify({ id: 'o', name: 'O' });
  await call('setModels', { name: 'newapi', models: ['m', 'o'], added: { o: made }, changes: {
    m: { name: 'Model', contextWindow: 1_048_576, maxTokens: null, reasoning: false, image: false },
    o: { name: 'o', contextWindow: 200_000, image: true }
  } });
  const models = JSON.parse(readFileSync(join(folder, 'models.json'), 'utf8')).providers.newapi.models;
  assert.equal(JSON.stringify(models[0]), JSON.stringify({ id: 'm', name: 'Model', contextWindow: 1_048_576, input: ['text'], reasoning: false, compat: { x: 1 } }), '各字段留在原处，清空的数字交给 Pi');
  assert.deepEqual(models[1], { id: 'o', contextWindow: 200_000, input: ['text', 'image'] }, '名字和编号一样就不写');
  await assert.rejects(call('setModels', { name: 'newapi', models: ['m'], changes: { m: { contextWindow: 0 } } }), /正整数/);
});

test('a provider renamed keeps its place, and its models are renamed in Pi\'s settings, the templates and the conversations', async () => {
  writeFileSync(join(folder, 'models.json'), JSON.stringify({ providers: { first: { models: [] }, newapi: { apiKey: 'k', models: [{ id: 'm' }, { id: 'n' }] }, last: { models: [] } } }));
  writeFileSync(join(folder, 'settings.json'), JSON.stringify({ defaultProvider: 'newapi', defaultModel: 'm', modelThinkingLevels: { 'newapi/m': 'high', 'other/m': 'low' }, theme: 'dark' }));
  await prompt('saveTemplate', { name: 't', mode: 'append', content: '说中文', models: ['newapi/n'] });
  const using = await host.service.createConversation({ agent: 'pi', kind: 'chat', model: 'newapi/n' }, '用 newapi', { kind: 'user' });
  const other = await host.service.createConversation({ agent: 'pi', kind: 'chat', model: 'first/n' }, '别的', { kind: 'user' });

  assert.deepEqual(await call('renameProvider', { name: 'newapi', to: 'XAPI' }), { conversations: 1 });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(folder, 'models.json'), 'utf8')).providers), ['first', 'XAPI', 'last']);
  assert.deepEqual(JSON.parse(readFileSync(join(folder, 'settings.json'), 'utf8')), { defaultProvider: 'XAPI', defaultModel: 'm', modelThinkingLevels: { 'XAPI/m': 'high', 'other/m': 'low' }, theme: 'dark' });
  await waitFor(async () => (await prompt('templates')).templates[0].models[0] === 'XAPI/n');
  assert.deepEqual(JSON.parse(readFileSync(join(folder, 'model-prompts', 'models.json'), 'utf8')), { 'XAPI/n': 't' });
  assert.equal(host.store.conversation(using.id)?.model, 'XAPI/n');
  assert.equal(host.store.conversation(other.id)?.model, 'first/n');

  await assert.rejects(call('renameProvider', { name: 'XAPI', to: 'first' }), /已有 first/);
  await assert.rejects(call('renameProvider', { name: 'XAPI', to: 'x api' }), /不能含空格/);
  await assert.rejects(call('renameProvider', { name: 'gone', to: 'y' }), /没有 gone/);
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
