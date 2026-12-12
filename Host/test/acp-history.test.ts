import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { antigravityFlavor } from '../src/agents/acp/antigravity.ts';
import { isAntigravityQuotaFolder } from '../src/agents/acp/antigravity-quota.ts';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import type { Host } from '../src/app.ts';
import { importer } from '../src/extensions/import/index.ts';
import { importConversation } from '../src/core/transitions/branches.ts';
import { connect, temporaryDirectory, testHost, waitFor } from './helpers.ts';

// Reading an ACP agent's own history (session/list, session/load) on the stand-in agy
// (test/fake-agy.ts), with made-up sessions only.

let directory: ReturnType<typeof temporaryDirectory>;
const hosts: Host[] = [];

beforeEach(() => { directory = temporaryDirectory(); });
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.close()));
  directory.remove();
});

async function start(env: Record<string, string>) {
  const path = join(directory.path, 'agy');
  writeFileSync(path, `#!/bin/sh\nexec node --disable-warning=ExperimentalWarning ${join(import.meta.dirname, 'fake-agy.ts')} "$@"\n`);
  chmodSync(path, 0o755);
  const driver = new AcpDriver({
    id: 'antigravity', name: 'Antigravity', command: path, args: ['acp'], flavor: antigravityFlavor,
    env: { FAKE_AGY_LOG: join(directory.path, 'agy.log'), FAKE_AGY_HISTORY_ROOT: directory.path, ...env },
    isInternalHistoryFolder: isAntigravityQuotaFolder
  }, { environment: async () => process.env, hostVersion: 'test', dataDirectory: directory.path, log: () => undefined });
  const host = await testHost(join(directory.path, 'host'), [driver], [importer()]);
  hosts.push(host);
  return { host, driver, client: await connect(host.port) };
}

const ids = (sessions: { nativeId: string }[]) => sessions.map(session => session.nativeId);

test('every page of the list is read, newest first, beyond the hundredth and the two hundred a page of the window shows', async () => {
  const { client } = await start({ FAKE_AGY_PAGES: '101' });
  assert.deepEqual((await client.call('import.counts', { agents: ['antigravity'] })).counts, { antigravity: 303 });
  const all = await client.call('import.candidates', { agent: 'antigravity', all: true });
  assert.equal(all.sessions.length, 303);
  assert.equal(all.sessions[0].nativeId, 'agy-302', 'the newest, on the last page');
  assert.equal((await client.call('import.candidates', { agent: 'antigravity' })).sessions.length, 50);
  // The oldest is found by its title, though 200 newer ones come before it.
  assert.deepEqual(ids((await client.call('import.candidates', { agent: 'antigravity', query: 'lorem 0' })).sessions).at(-1), 'agy-0');
  client.socket.close();
});

test('a list that repeats a page says it could not be read, not that there is nothing', async () => {
  const { client } = await start({ FAKE_AGY_PAGES: '3', FAKE_AGY_SAME_CURSOR: '1' });
  const counted = await client.call('import.counts', { agents: ['antigravity'] });
  assert.deepEqual(counted.counts, { antigravity: 0 });
  assert.equal(counted.unlisted.length, 1);
  assert.equal(counted.unlisted[0].agent, 'antigravity');
  assert.match(counted.unlisted[0].error, /重复返回同一页/);
  client.socket.close();
});

test('an image alone in a message comes in as an attachment, a link as its name, and two messages in a row stay two', async () => {
  const project = join(directory.path, 'project');
  mkdirSync(project);
  const { host, client } = await start({ FAKE_AGY_MEDIA: project });
  const done = await client.call('import.run', { agent: 'antigravity', nativeIds: ['agy-media'] });
  assert.equal(done.failed.length, 0);
  const turns = host.store.conversationTurns(done.imported[0].conversationId);
  assert.deepEqual(turns.map(turn => turn.input.text), ['附件：lorem.pdf（file:///tmp/lorem.pdf）', '乙', '丙']);
  const [image] = turns[0]!.input.attachments;
  assert.equal(image?.mimeType, 'image/png');
  assert.equal(readFileSync(host.store.attachment(image!.id)!.path, 'utf8'), 'png');
  assert.deepEqual(host.store.item(turns[0]!.userItemId!)?.data.attachments, turns[0]!.input.attachments);
  // No time of its own: none is made up from the day of the import.
  assert.deepEqual([turns[0]!.startedAt, turns[0]!.completedAt], [null, null]);
  client.socket.close();
});

test('a session whose folder is gone is read in the folder chosen for it, and goes on there', async () => {
  const project = join(directory.path, 'project');
  const moved = join(directory.path, 'moved');
  mkdirSync(project);
  const { host, client } = await start({ FAKE_AGY_MEDIA: project });
  renameSync(project, moved);
  const refused = await client.call('import.run', { agent: 'antigravity', nativeIds: ['agy-media'] });
  assert.match(refused.failed[0].error, /原文件夹不在了/);
  const done = await client.call('import.run', { agent: 'antigravity', nativeIds: ['agy-media'], directories: { 'agy-media': moved } });
  assert.equal(host.store.conversation(done.imported[0].conversationId)?.cwd, moved);
  const log = readFileSync(join(directory.path, 'agy.log'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.ok(log.some(entry => entry.loadSession?.sessionId === 'agy-media' && entry.loadSession.cwd === moved));
  client.socket.close();
});

test('the limits folder of another OrZen on this Mac is not a session to import, a project of the same name is', async () => {
  const other = join(directory.path, 'other-orzen');
  const quota = join(other, 'acp', 'antigravity-quota');
  mkdirSync(quota, { recursive: true });
  writeFileSync(join(other, 'host.sqlite'), '');
  const lookalike = join(directory.path, 'work', 'acp', 'antigravity-quota');
  mkdirSync(lookalike, { recursive: true });
  assert.equal(await isAntigravityQuotaFolder(quota), true);
  assert.equal(await isAntigravityQuotaFolder(lookalike), false);
  const { client } = await start({ FAKE_AGY_IGNORE_DIR: quota });
  const listed = ids((await client.call('import.candidates', { agent: 'antigravity', all: true })).sessions);
  assert.equal(listed.includes('agy-quota'), false);
  assert.ok(listed.includes('agy-old'));
  client.socket.close();
});

test('an earlier import without its images gets them back, its later turns untouched', async () => {
  const project = join(directory.path, 'project');
  mkdirSync(project);
  const { host, client, driver } = await start({ FAKE_AGY_MEDIA: project });
  // As an import before images were kept left it: the messages run together, and no attachments.
  const history = await driver.readSession('agy-media', { legacyGrouping: true });
  const id = host.store.write(tx => importConversation(tx, 'antigravity', history, 'project', null, false,
    history.turns.map(turn => ({ original: turn.text, text: turn.text, attachments: [] })), null)).id;
  assert.deepEqual(host.store.conversationTurns(id).map(turn => turn.input.text), ['', '乙丙']);
  const listed = await client.call('import.candidates', { agent: 'antigravity', all: true });
  assert.equal(listed.sessions.find((session: { nativeId: string }) => session.nativeId === 'agy-media').repairable, true);
  await client.call('import.selected', { agent: 'antigravity', id: 'one', nativeIds: ['agy-media'], repairs: ['agy-media'] });
  const progress = await waitFor(async () => {
    const { progress } = await client.call('import.selectedProgress', { id: 'one' });
    return !progress.running && progress;
  }, 30_000);
  assert.deepEqual(progress.succeeded, ['agy-media']);
  const turns = host.store.conversationTurns(id);
  assert.deepEqual(turns.map(turn => [turn.input.text, turn.input.attachments.length]), [['附件：lorem.pdf（file:///tmp/lorem.pdf）', 1], ['乙丙', 0]]);
  assert.equal(host.store.conversation(id)?.imported?.media, true);
  assert.equal(host.store.conversations().filter(conversation => conversation.imported?.nativeId === 'agy-media').length, 1);
  client.socket.close();
});
