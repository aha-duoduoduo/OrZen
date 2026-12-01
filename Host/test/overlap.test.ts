import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkpoints } from '../src/extensions/checkpoints/index.ts';
import { FakeDriver, PROGRAMS_MS, temporaryDirectory, testHost, waitFor } from './helpers.ts';

// Every step waits on git taking a snapshot, which a busy machine makes slow.
test('a turn is told which other conversations change files in its working tree', async () => {
  const directory = temporaryDirectory();
  const claude = new FakeDriver('claude');
  const host = await testHost(directory.path, [claude], [checkpoints()]);
  try {
    const repository = join(directory.path, 'ifn');
    mkdirSync(repository, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', repository, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]);
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repository, 'a.txt'), '1');
    git('add', '.');
    git('commit', '-q', '-m', 'start');
    const start = (name: string) => host.service.send({ requestId: name, from: { kind: 'user' }, create: { agent: 'claude', kind: 'project', cwd: repository }, text: name });

    const web = await start('网页');
    const first = await waitFor(() => claude.sessions.find(session => session.sent.length === 1), PROGRAMS_MS);
    assert.equal(first.sent[0]?.context.some(text => /Other conversations/.test(text)), false, '只有它自己');
    // The same size, in the same second as the index was written: still seen as changed.
    writeFileSync(join(repository, 'a.txt'), '2');

    await start('安卓');
    const second = await waitFor(() => claude.sessions.find(session => session !== first && session.sent.length === 1), PROGRAMS_MS);
    const told = second.sent[0]?.context.find(text => /Other conversations/.test(text)) ?? '';
    assert.match(told, new RegExp(`"网页" \\(${web.conversationId}, claude\\) is running now; since its turn began, these files changed here: a.txt`));
    assert.match(told, /worktree/);

    // Done but left uncommitted: still told.
    first.end();
    await waitFor(() => host.store.recentItems(web.conversationId, 20).some(item => item.kind === 'x.checkpoints.turn'), PROGRAMS_MS);
    second.end();
    await host.service.send({ requestId: 'again', from: { kind: 'user' }, conversationId: (await waitFor(() => host.store.conversations().find(entry => entry.title === '安卓'), PROGRAMS_MS))!.id, text: '接着' });
    const again = await waitFor(() => claude.sessions.flatMap(session => session.sent).find(input => input.text === '接着'), PROGRAMS_MS);
    assert.match(again.context.find(text => /Other conversations/.test(text)) ?? '', /"网页" .* left these files uncommitted: a.txt/);
  } finally {
    await host.close();
    directory.remove();
  }
});
