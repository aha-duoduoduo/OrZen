import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { NativeHistory } from '../src/contracts/agents.ts';
import { importer } from '../src/extensions/import/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

test('imports retain per-item results and relocate only explicitly mapped sessions to existing directories', async () => {
  const directory = temporaryDirectory();
  const relocated = join(directory.path, 'relocated');
  mkdirSync(relocated);
  class ImportDriver extends FakeDriver {
    async readSession(nativeId: string): Promise<NativeHistory> {
      return { nativeId, title: nativeId, cwd: join(directory.path, 'missing'), createdAt: null, updatedAt: null, model: null,
        turns: [{ text: 'earlier question', status: 'completed', items: [], model: null, nativeTurnId: null, startedAt: null, completedAt: null }] };
    }
    async listSessions({ archived }: { archived?: boolean }) {
      return Promise.all((archived ? ['shelved'] : ['first', 'second', 'third']).map(id => this.readSession(id)));
    }
  }
  const host = await testHost(directory.path, [new ImportDriver()], [importer()]);
  try {
    const client = await connect(host.port);
    const candidates = await client.call('import.candidates', { agent: 'fake' });
    assert.ok(candidates.sessions.every((session: { folderExists: boolean }) => !session.folderExists));
    const result = await client.call('import.run', { agent: 'fake', nativeIds: ['first', 'second'], directories: { first: relocated, second: join(directory.path, 'absent') } });
    assert.equal(result.imported.length, 1);
    assert.equal(result.failed[0].nativeId, 'second');
    assert.equal(host.store.conversation(result.imported[0].conversationId)?.cwd, relocated);
    const conversation = host.store.conversation(result.imported[0].conversationId);
    assert.equal(conversation?.readAt, conversation?.activityAt);
    const retry = await client.call('import.run', { agent: 'fake', nativeIds: ['second'], directories: { second: relocated } });
    assert.equal(retry.imported.length, 1);
    const original = await client.call('import.run', { agent: 'fake', nativeIds: ['third'] });
    assert.equal(host.store.conversation(original.imported[0].conversationId)?.cwd, join(directory.path, 'missing'));
    assert.equal(host.store.conversation(original.imported[0].conversationId)?.archivedAt, null);
    const archived = await client.call('import.candidates', { agent: 'fake', archived: true });
    assert.deepEqual(archived.sessions.map((session: { nativeId: string }) => session.nativeId), ['shelved']);
    const shelved = await client.call('import.run', { agent: 'fake', nativeIds: ['shelved'], archived: true });
    const shelf = host.store.conversation(shelved.imported[0].conversationId);
    assert.ok(shelf?.archivedAt && shelf.archivedAt === shelf.activityAt);
    await assert.rejects(client.call('import.run', { agent: 'fake', nativeIds: ['fourth'], directories: [] }), { code: 'invalid' });
    // The same session imported twice at once is one conversation.
    const twice = await Promise.allSettled([1, 2].map(() => host.service.importSession('fake', 'twice', [])));
    assert.deepEqual(twice.map(entry => entry.status).sort(), ['fulfilled', 'rejected']);
    client.socket.close();
  } finally { await host.close(); directory.remove(); }
});

test('importing everything runs in the Host past the 50 a request takes, through the app going away, with progress', async () => {
  const directory = temporaryDirectory();
  const ids = Array.from({ length: 120 }, (_, index) => `session-${index}`);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  class ManyDriver extends FakeDriver {
    async readSession(nativeId: string): Promise<NativeHistory> {
      if (nativeId === 'session-7') throw new Error('unreadable');
      if (nativeId === 'session-60') await held;
      return { nativeId, title: 'lorem', cwd: directory.path, createdAt: null, updatedAt: null, model: null,
        turns: [{ text: 'ipsum', status: 'completed', items: [], model: null, nativeTurnId: null, startedAt: null, completedAt: null }] };
    }
    async listSessions({ archived }: { archived?: boolean }) {
      return Promise.all((archived ? ['shelved'] : ids).map(id => this.readSession(id === 'session-7' ? 'listed' : id).then(entry => ({ ...entry, nativeId: id }))));
    }
  }
  const host = await testHost(directory.path, [new ManyDriver()], [importer()]);
  try {
    await host.service.importSession('fake', 'session-0', []);
    const leaving = await connect(host.port);
    const started = await leaving.call('import.all', { agents: ['fake', 'absent'] });
    assert.equal(started.progress.running, true);
    leaving.socket.close();
    const watching = await connect(host.port);
    const again = await watching.call('import.all', { agents: ['fake'] });
    assert.deepEqual(again.progress.agents, ['fake', 'absent']);
    assert.equal(again.progress.running, true);
    release();
    const done = await waitFor(async () => {
      const { progress } = await watching.call('import.progress');
      return !progress.running && progress;
    }, 10_000);
    assert.equal(done.total, 120);
    assert.equal(done.done, 120);
    assert.equal(done.imported, 119);
    assert.deepEqual(done.failed.map((entry: { nativeId: string }) => entry.nativeId), ['session-7']);
    assert.deepEqual(done.unlisted.map((entry: { agent: string }) => entry.agent), ['absent']);
    // Only the one that failed is still not in; an agent whose sessions cannot be listed has none.
    assert.deepEqual((await watching.call('import.counts', { agents: ['fake', 'absent'] })).counts, { fake: 1, absent: 0 });
    assert.ok(host.store.holdsNativeSession('fake', 'session-119'));
    assert.ok(host.store.holdsNativeSession('fake', 'shelved'));
    assert.equal(host.store.conversations({ includeArchived: true }).filter(conversation => conversation.archivedAt).length, 1);
    const last = await waitFor(() => watching.pushed.findLast(message => message.type === 'extension' && message.name === 'import' && message.event === 'progress'));
    assert.equal(last.data.running, false);
    await assert.rejects(watching.call('import.all', { agents: [] }), { code: 'invalid' });
    watching.socket.close();
  } finally { await host.close(); directory.remove(); }
});
