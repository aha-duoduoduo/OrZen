import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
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
    }, 30_000);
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

test('a session in a git worktree goes under its repository, and one started without a project, in an app\'s own data or right in the home folder, into the chats', async () => {
  const directory = temporaryDirectory();
  const repository = join(realpathSync(directory.path), 'app');
  mkdirSync(repository);
  const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], { stdio: 'ignore' });
  git('init', '-q');
  git('-c', 'user.name=lorem', '-c', 'user.email=lorem@example.com', 'commit', '-q', '--allow-empty', '-m', 'ipsum');
  const inside = join(repository, '.claude', 'worktrees', 'brave-hopper-1a2b3c');
  git('worktree', 'add', '-q', '-b', 'brave', inside);
  mkdirSync(join(inside, 'src'));
  const beside = join(realpathSync(directory.path), 'app-feature');
  git('worktree', 'add', '-q', '-b', 'feature', beside);
  const places: Record<string, string> = {
    main: repository,
    folder: join(repository, 'docs'),
    inside: join(inside, 'src'),
    beside,
    removed: join(repository, '.claude', 'worktrees', 'gone-4d5e6f'),
    elsewhere: join(realpathSync(directory.path), 'plain'),
    scratch: join(homedir(), 'Library', 'Application Support', 'Claude', 'scratch-workspaces', 'lorem', 'scratch-2026-12-02-abcdef'),
    t3: join(homedir(), '.t3', 'scratch', '2026-11-19-ipsum-4c1b7f11'),
    cache: join(homedir(), 'Library', 'Caches', 'lorem', 'Profiles', 'ipsum.default'),
    icloud: join(homedir(), 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'lorem'),
    home: homedir(),
    desktop: join(homedir(), 'Desktop') + '/',
    onDesktop: join(homedir(), 'Desktop', 'lorem')
  };
  class PlacedDriver extends FakeDriver {
    async readSession(nativeId: string): Promise<NativeHistory> {
      return { nativeId, title: nativeId, cwd: places[nativeId]!, createdAt: null, updatedAt: null, model: null,
        turns: [{ text: 'dolor', status: 'completed', items: [], model: null, nativeTurnId: null, startedAt: null, completedAt: null }] };
    }
    async listSessions() {
      return Promise.all(Object.keys(places).map(id => this.readSession(id)));
    }
  }
  const host = await testHost(directory.path, [new PlacedDriver()], [importer()]);
  try {
    const client = await connect(host.port);
    const result = await client.call('import.run', { agent: 'fake', nativeIds: Object.keys(places) });
    assert.equal(result.imported.length, Object.keys(places).length);
    const placed = Object.fromEntries(result.imported.map(({ nativeId, conversationId }: { nativeId: string; conversationId: string }) => {
      const conversation = host.store.conversation(conversationId)!;
      return [nativeId, { kind: conversation.kind, cwd: conversation.cwd, project: conversation.project ?? null }];
    }));
    // Each keeps the folder it ran in, to go on there.
    for (const [nativeId, cwd] of Object.entries(places)) assert.equal(placed[nativeId].cwd, cwd);
    assert.deepEqual(Object.fromEntries(Object.entries(placed).map(([nativeId, { kind, project }]) => [nativeId, { kind, project }])), {
      main: { kind: 'project', project: null },
      folder: { kind: 'project', project: null },
      inside: { kind: 'project', project: repository },
      beside: { kind: 'project', project: repository },
      removed: { kind: 'project', project: repository },
      elsewhere: { kind: 'project', project: null },
      scratch: { kind: 'chat', project: null },
      t3: { kind: 'chat', project: null },
      cache: { kind: 'chat', project: null },
      icloud: { kind: 'project', project: null },
      home: { kind: 'chat', project: null },
      desktop: { kind: 'chat', project: null },
      onDesktop: { kind: 'project', project: null }
    });
    // Deleting the project takes the conversations listed under it too.
    assert.deepEqual(host.store.conversationsIn(repository).map(conversation => conversation.title).sort(), ['beside', 'inside', 'main', 'removed']);
    client.socket.close();
  } finally { await host.close(); directory.remove(); }
});

test('a choice made by hand is imported in the Host, survives a restart, and says which came in and which did not', async () => {
  const directory = temporaryDirectory();
  let hold = true;
  let reached!: () => void;
  const waiting = new Promise<void>(resolve => { reached = resolve; });
  class SlowDriver extends FakeDriver {
    async readSession(nativeId: string): Promise<NativeHistory> {
      if (nativeId === 'broken') throw new Error('lorem');
      if (nativeId === 'slow' && hold) { reached(); await new Promise(() => undefined); }
      return { nativeId, title: nativeId, cwd: directory.path, createdAt: null, updatedAt: null, model: null,
        turns: [{ text: 'ipsum', status: 'completed', items: [], model: null, nativeTurnId: null, startedAt: null, completedAt: null }] };
    }
    async listSessions() { return []; }
  }
  const data = join(directory.path, 'host');
  let host = await testHost(data, [new SlowDriver()], [importer()]);
  try {
    let client = await connect(host.port);
    const chosen = { agent: 'fake', id: 'pick', nativeIds: ['first', 'broken', 'slow', 'last'] };
    const started = await client.call('import.selected', chosen);
    assert.deepEqual([started.progress.running, started.progress.total], [true, 4]);
    // The same choice asked again is the same import.
    assert.equal((await client.call('import.selected', chosen)).progress.id, 'pick');
    await waiting;
    client.socket.close();
    await host.close();
    hold = false;
    host = await testHost(data, [new SlowDriver()], [importer()]);
    client = await connect(host.port);
    const done = await waitFor(async () => {
      const { progress } = await client.call('import.selectedProgress', { id: 'pick' });
      return progress && !progress.running && progress;
    }, 30_000);
    assert.deepEqual(done.succeeded, ['first', 'slow', 'last']);
    assert.deepEqual(done.failed.map((entry: { nativeId: string }) => entry.nativeId), ['broken']);
    assert.ok(['first', 'slow', 'last'].every(id => host.store.holdsNativeSession('fake', id)));
    assert.equal(host.store.conversations().length, 3, 'one conversation each, the one done before the restart too');
    client.socket.close();
  } finally { await host.close(); directory.remove(); }
});

test('an agent whose sessions cannot be listed is counted as unreadable, not as having none', async () => {
  const directory = temporaryDirectory();
  class Unlisted extends FakeDriver {
    async readSession(): Promise<NativeHistory> { throw new Error('lorem'); }
    async listSessions(): Promise<never> { throw new Error('ipsum'); }
  }
  const host = await testHost(directory.path, [new Unlisted()], [importer()]);
  try {
    const client = await connect(host.port);
    const counted = await client.call('import.counts', { agents: ['fake'] });
    assert.deepEqual(counted, { counts: { fake: 0 }, unlisted: [{ agent: 'fake', error: 'ipsum' }] });
    client.socket.close();
  } finally { await host.close(); directory.remove(); }
});
