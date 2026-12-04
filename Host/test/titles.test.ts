import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { lightModel } from '../src/agents/light.ts';
import { titles } from '../src/extensions/titles/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

// A conversation's first message goes to the model that titles it: left to OrZen, that is a model
// of the conversation's own Harness, never another's (the user's rule, 2026-12-04).

let directory: ReturnType<typeof temporaryDirectory>;
let own: FakeDriver;
let other: FakeDriver;
let host: Host;
const asked: { agent: string; model: string | null | undefined }[] = [];

beforeEach(async () => {
  directory = temporaryDirectory();
  asked.length = 0;
  own = new FakeDriver('own');
  other = new FakeDriver('other');
  own.models = [{ id: 'big', name: 'Big', efforts: [] }];
  other.models = [{ id: 'big', name: 'Big', efforts: [] }, { id: 'quick', name: 'Quick', efforts: [], light: true }];
  for (const driver of [own, other]) {
    driver.generate = async input => {
      asked.push({ agent: driver.id, model: input.model });
      return `${driver.id} 的标题`;
    };
  }
  host = await testHost(directory.path, [other, own], [titles()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const start = (text = '蓝色茶壶的齿轮排序') => host.service.send({
  requestId: crypto.randomUUID(), from: { kind: 'user', client: 'iPhone' }, create: { agent: 'own', kind: 'chat' }, text
});

test('left to itself, a conversation is titled by its own Harness, though another has a light model', async () => {
  const sent = await start();
  await waitFor(() => host.store.conversation(sent.conversationId)?.titleSource === 'generated');
  assert.deepEqual(asked, [{ agent: 'own', model: null }]);
  assert.equal(host.store.conversation(sent.conversationId)?.title, 'own 的标题');
});

test('a Harness that is not signed in titles nothing, and no other Harness does it instead', async () => {
  own.statusOverride = { login: { signedIn: false, account: null, expiresAt: null } };
  const sent = await start();
  await new Promise(resolve => setTimeout(resolve, 100));
  own.latest.end();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(asked, []);
  assert.equal(host.store.conversation(sent.conversationId)?.titleSource, 'auto');
  assert.equal(host.store.conversation(sent.conversationId)?.title, '蓝色茶壶的齿轮排序');
});

test('asked to title again while its Harness is not signed in, it fails and the title stays', async () => {
  const sent = await start();
  await waitFor(() => host.store.conversation(sent.conversationId)?.titleSource === 'generated');
  own.latest.end();
  host.service.setGeneratedTitle(sent.conversationId, 'Not logged in · Please run /login');
  own.statusOverride = { login: { signedIn: false, account: null, expiresAt: null } };
  const client = await connect(host.port);
  await assert.rejects(client.call('titles.regenerate', { conversationId: sent.conversationId }), /Fake own 现在用不了/);
  assert.equal(host.store.conversation(sent.conversationId)?.title, 'Not logged in · Please run /login');
  assert.equal(asked.length, 1);
});

test('another Harness titles it when the user set that one for this Harness', async () => {
  const client = await connect(host.port);
  await client.call('extensions.configure', { name: 'titles', values: { generators: { own: { agent: 'other', model: 'quick' } } } });
  const sent = await start();
  await waitFor(() => host.store.conversation(sent.conversationId)?.titleSource === 'generated');
  assert.deepEqual(asked, [{ agent: 'other', model: 'quick' }]);
});

test('a Harness that names its sessions is taken at its word; without its name by the first turn\'s end, its light model titles it', async () => {
  own.capabilities.titles = true;
  own.models = [{ id: 'big', name: 'Big', efforts: [] }, { id: 'quick', name: 'Quick', efforts: [], light: true }];
  const named = await start();
  own.latest.emit({ type: 'info', title: '“茶壶齿轮排序”' });
  own.latest.end();
  await waitFor(() => host.store.conversation(named.conversationId)?.titleSource === 'generated');
  assert.equal(host.store.conversation(named.conversationId)?.title, '茶壶齿轮排序');
  // Named again later, it keeps the first name.
  own.latest.emit({ type: 'info', title: '别的名字' });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(host.store.conversation(named.conversationId)?.title, '茶壶齿轮排序');
  assert.deepEqual(asked, []);

  const unnamed = await start('紫色茶壶');
  own.latest.end();
  await waitFor(() => host.store.conversation(unnamed.conversationId)?.titleSource === 'generated');
  assert.deepEqual(asked, [{ agent: 'own', model: 'quick' }]);
});

test('the light model is the newest of a light tier, by the model lists the agents gave on 2026-12-04', () => {
  const codex = ['gpt-6-sol', 'gpt-6-astra', 'gpt-6-terra', 'gpt-5.6-luna', 'gpt-6-luna'].map(id => ({ id }));
  assert.equal(lightModel(codex)?.id, 'gpt-6-luna');
  const claude = [
    { id: 'default', name: 'Default (recommended)' }, { id: 'opus', name: 'Opus 5.5' }, { id: 'haiku', name: 'Haiku 5.5' },
    { id: 'claude-haiku-4-5-20251001', name: 'Haiku 4.5' }, { id: 'claude-sonnet-5', name: 'Sonnet 5' }
  ];
  assert.equal(lightModel(claude)?.id, 'haiku');
  const deepseek = [
    { id: 'deepseek-v4-flash', name: 'deepseek-v4-flash' }, { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }, { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }
  ];
  assert.equal(lightModel(deepseek)?.id, 'deepseek-flash');
  const antigravity = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'claude-opus-5-5', 'claude-sonnet-5-5'].map(id => ({ id }));
  assert.equal(lightModel(antigravity), undefined);
  assert.equal(lightModel([{ id: 'gemini-3-pro', name: 'Gemini 3 Pro' }]), undefined);
});
