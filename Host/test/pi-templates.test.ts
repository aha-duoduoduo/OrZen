import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { piConfig } from '../src/extensions/pi-config/index.ts';
import { prompts } from '../src/extensions/prompts/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let host: Host;
let pi: string;

beforeEach(async () => {
  directory = temporaryDirectory();
  pi = join(directory.path, 'pi-agent');
  host = await testHost(join(directory.path, 'data'), [Object.assign(new FakeDriver('pi'), { directory: async () => pi })], [piConfig(), prompts()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

test('a template is a Markdown file in Pi\'s folder, its models in models.json, and Pi gets the extension with the first one', async () => {
  const client = await connect(host.port);
  assert.deepEqual((await client.call('prompts.templates')).templates, []);
  assert.equal(existsSync(join(pi, 'extensions', 'orzen-model-prompts.ts')), false);

  await client.call('prompts.saveTemplate', { name: '说人话', mode: 'replace', content: '工程事实汇报。\n', models: ['newapi/deepseek-v4-flash', 'newapi/glm-5.3'] });
  await client.call('prompts.saveTemplate', { name: '简短', mode: 'append', content: '回答简短。', models: ['newapi/glm-5.3'] });
  assert.equal(readFileSync(join(pi, 'model-prompts', '说人话.md'), 'utf8'), '---\nmode: replace\n---\n工程事实汇报。\n');
  // A model has one template: GLM moved to the second.
  assert.deepEqual(JSON.parse(readFileSync(join(pi, 'model-prompts', 'models.json'), 'utf8')), { 'newapi/deepseek-v4-flash': '说人话', 'newapi/glm-5.3': '简短' });
  assert.equal(readFileSync(join(pi, 'extensions', 'orzen-model-prompts.ts'), 'utf8'), readFileSync(new URL('../src/extensions/shared/pi-model-prompts.ts', import.meta.url), 'utf8'));

  // Renamed with its models changed; then removed, taking its models with it.
  await client.call('prompts.saveTemplate', { name: '工程汇报', previous: '说人话', mode: 'replace', content: '工程事实汇报。', models: ['newapi/kimi-k3'] });
  const listed = (await client.call('prompts.templates')).templates;
  assert.deepEqual(listed.map((template: { name: string; models: string[] }) => [template.name, template.models]), [['工程汇报', ['newapi/kimi-k3']], ['简短', ['newapi/glm-5.3']]]);
  assert.equal(existsSync(join(pi, 'model-prompts', '说人话.md')), false);
  await client.call('prompts.removeTemplate', { name: '简短' });
  assert.deepEqual(JSON.parse(readFileSync(join(pi, 'model-prompts', 'models.json'), 'utf8')), { 'newapi/kimi-k3': '工程汇报' });

  await assert.rejects(client.call('prompts.saveTemplate', { name: '工程汇报', mode: 'append', content: 'x', models: [] }), /已有名为/);
  await assert.rejects(client.call('prompts.saveTemplate', { name: '../x', mode: 'append', content: 'x', models: [] }), /模板名/);
  await assert.rejects(client.call('prompts.saveTemplate', { name: 'x', mode: 'append', content: 'x', models: ['deepseek'] }), /提供方\/模型/);
  client.socket.close();
});

test('the extension an earlier Host put into Pi\'s folder is brought up to this one once the Host starts', async () => {
  const folder = join(directory.path, 'earlier');
  mkdirSync(join(folder, 'extensions'), { recursive: true });
  writeFileSync(join(folder, 'extensions', 'orzen-model-prompts.ts'), '// an earlier version\n');
  const second = await testHost(join(directory.path, 'second'), [Object.assign(new FakeDriver('pi'), { directory: async () => folder })], [piConfig()]);
  const source = readFileSync(new URL('../src/extensions/shared/pi-model-prompts.ts', import.meta.url), 'utf8');
  await waitFor(() => readFileSync(join(folder, 'extensions', 'orzen-model-prompts.ts'), 'utf8') === source);
  await second.close();
});

test('a machine with no Pi has nothing', async () => {
  const third = await testHost(join(directory.path, 'third'), [new FakeDriver('fake')], [piConfig(), prompts()]);
  const other = await connect(third.port);
  assert.deepEqual(await other.call('pi-config.list'), { installed: false, items: [] });
  assert.deepEqual(await other.call('prompts.templates'), { templates: [], installed: false });
  await assert.rejects(other.call('prompts.removeTemplate', { name: '简短' }), { code: 'not_found' });
  other.socket.close();
  await third.close();
});
