import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { voice } from '../src/extensions/voice/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

// Stand-in plugins. `echo`: the words so far are a character for each 3200 bytes heard (0.1 s of
// sound), the whole of them again as the final line. `broken`: says why on its error output and
// exits with 3. `stuck`: never ends.
const ECHO = `#!/usr/bin/env node
const words = '甲乙丙丁戊己庚辛';
let heard = 0, shown = 0;
process.stdin.on('data', chunk => {
  heard += chunk.length;
  const count = Math.min(words.length, Math.floor(heard / 3200));
  if (count > shown) { shown = count; process.stdout.write(words.slice(0, count) + '\\n'); }
});
process.stdin.on('end', () => { process.stdout.write(words.slice(0, shown) + '。\\n'); });
`;
const BROKEN = '#!/bin/sh\ncat > /dev/null\necho "密钥不对" >&2\nexit 3\n';
const STUCK = '#!/bin/sh\nexec sleep 60\n';


let directory: ReturnType<typeof temporaryDirectory>;
let host: Host;
let folder: string;

const plugin = (name: string, text: string, inFolder = false) => {
  const path = inFolder ? join(folder, name, 'run') : join(folder, name);
  if (inFolder) mkdirSync(join(folder, name), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
};

const tenth = () => Buffer.alloc(3200).toString('base64');

beforeEach(async () => {
  directory = temporaryDirectory();
  host = await testHost(directory.path, [new FakeDriver()], [voice({ finishMs: 2_000 })]);
  const app = await connect(host.port);
  folder = (await app.call('voice.plugins')).folder;
  app.socket.close();
  mkdirSync(folder, { recursive: true });
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

test('the words come as the plugin writes them, its last line the final words', async () => {
  plugin('echo.mjs', ECHO);
  writeFileSync(join(folder, 'notes.txt'), 'not a program');
  const app = await connect(host.port);
  assert.deepEqual((await app.call('voice.plugins')).plugins, ['echo']);
  assert.deepEqual(await app.call('voice.start', { session: 'a' }), { plugin: 'echo' });
  for (let index = 0; index < 3; index += 1) await app.call('voice.audio', { session: 'a', data: tenth() });
  await waitFor(() => app.pushed.find(message => message.data?.text === '甲乙丙'));
  await app.call('voice.end', { session: 'a' });
  const done = await waitFor(() => app.pushed.find(message => message.event === 'done'));
  assert.deepEqual(done, { type: 'extension', name: 'voice', event: 'done', data: { session: 'a', text: '甲乙丙。' } });
  // Sound sent close together may reach the plugin as one read; the final line comes as words too.
  assert.deepEqual(app.pushed.filter(message => message.event === 'text').slice(-2).map(message => message.data.text), ['甲乙丙', '甲乙丙。']);
  app.socket.close();
});

test('a plugin chosen by name, in a folder of its own', async () => {
  plugin('echo.mjs', ECHO);
  plugin('other', ECHO, true);
  const app = await connect(host.port);
  assert.deepEqual((await app.call('voice.plugins')).plugins, ['echo', 'other']);
  assert.deepEqual(await app.call('voice.start', { session: 'b', plugin: 'other' }), { plugin: 'other' });
  assert.deepEqual(await app.call('voice.start', { session: 'c', plugin: 'gone' }), { plugin: 'echo' });
  await app.call('voice.cancel', { session: 'c' });
  await app.call('voice.end', { session: 'b' });
  assert.equal((await waitFor(() => app.pushed.find(message => message.event === 'done'))).data.session, 'b');
  app.socket.close();
});

test('a failing plugin says why; one that does not end, or is called off, ends', async () => {
  plugin('broken', BROKEN);
  plugin('stuck', STUCK);
  const app = await connect(host.port);
  await app.call('voice.start', { session: 'd', plugin: 'broken' });
  await app.call('voice.end', { session: 'd' });
  assert.equal((await waitFor(() => app.pushed.find(message => message.event === 'failed' && message.data.session === 'd'))).data.error, '密钥不对');

  await app.call('voice.start', { session: 'e', plugin: 'stuck' });
  await app.call('voice.end', { session: 'e' });
  assert.equal((await waitFor(() => app.pushed.find(message => message.data?.session === 'e'))).data.error, '识别插件没有及时结束');

  await app.call('voice.start', { session: 'f', plugin: 'broken' });
  await app.call('voice.cancel', { session: 'f' });
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(app.pushed.find(message => message.data?.session === 'f'), undefined, 'nothing after it is called off');
  app.socket.close();
});

test('without plugins it says so', async () => {
  const app = await connect(host.port);
  assert.deepEqual((await app.call('voice.plugins')).plugins, []);
  await assert.rejects(app.call('voice.start', { session: 'g' }), { code: 'not_found' });
  app.socket.close();
});
