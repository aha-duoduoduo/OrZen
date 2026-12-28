import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { antigravityFlavor, deleteAntigravitySession } from '../src/agents/acp/antigravity.ts';
import { deleteFromDeepSeek } from '../src/agents/acp/deepseek-delete.ts';
import { deepSeekHistory } from '../src/agents/acp/deepseek-history.ts';
import { projectKey } from '../src/agents/acp/deepseek-replay.ts';
import { AcpBranches } from '../src/agents/acp/branches.ts';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import type { AcpAgentConfig } from '../src/agents/acp/session.ts';
import { temporaryDirectory } from './helpers.ts';

// Deleting takes files away for good, and what it took wrongly shows only when it is looked for.
let directory: ReturnType<typeof temporaryDirectory>;
let home: string;

beforeEach(() => {
  directory = temporaryDirectory();
  home = join(directory.path, 'dsh');
});
afterEach(() => directory.remove());

const folder = (...name: string[]) => {
  mkdirSync(join(directory.path, ...name), { recursive: true });
  return realpathSync(join(directory.path, ...name));
};

/// A session as DeepSeek Harness 0.3.0-rc.4 keeps it, with what its projection cache has of it.
function session(cwd: string, id: string, header: Record<string, unknown> = {}): { path: string; cache: string } {
  const path = join(home, 'sessions', projectKey(cwd), id);
  const caches = join(home, 'storages', 'session_projcache', 'sessions');
  mkdirSync(path, { recursive: true });
  mkdirSync(caches, { recursive: true });
  writeFileSync(join(path, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session', version: 4, id, cwd, isSeeded: false, delegationDepth: 0, ...header })}\n`)));
  writeFileSync(join(caches, `${id}.json`), '{}');
  return { path, cache: join(caches, `${id}.json`) };
}

const there = (kept: { path: string; cache: string }) => [existsSync(kept.path), existsSync(kept.cache)];

test('a DeepSeek session goes with its subagents\' and what is cached of them; another of its folder, and one that came from it by going back, stay', async () => {
  const cwd = folder('project');
  const id = randomUUID();
  const gone = session(cwd, id);
  const subagent = randomUUID();
  const under = [session(cwd, subagent, { parentSession: id, delegationDepth: 1 }), session(folder('other'), randomUUID(), { parentSession: subagent, delegationDepth: 2 })];
  const stays = [session(cwd, randomUUID()), session(cwd, randomUUID(), { parentSession: id, origin: 'rewind' }), session(cwd, randomUUID(), { parentSession: randomUUID(), delegationDepth: 1 })];
  await deleteFromDeepSeek(home, id, cwd);
  for (const kept of [gone, ...under]) assert.deepEqual(there(kept), [false, false]);
  for (const kept of stays) assert.deepEqual(there(kept), [true, true]);
});

test('of a DeepSeek session with copies only the one of the folder named goes, and never one kept for another machine unless its folder is', async () => {
  const [own, other, lent] = [folder('own'), folder('other'), folder('remote-workspaces', '@machine', 'digest')];
  const id = randomUUID();
  const lentCopy = session(lent, id);
  await deleteFromDeepSeek(home, id, own);
  assert.ok(existsSync(lentCopy.path), '借用目录里的不算这台主机自己的');
  const [ownCopy, otherCopy] = [session(own, id), session(other, id)];
  await assert.rejects(deleteFromDeepSeek(home, id, folder('elsewhere')), /不止一份/);
  await deleteFromDeepSeek(home, id, own);
  assert.deepEqual([ownCopy, otherCopy, lentCopy].map(copy => existsSync(copy.path)), [false, true, true]);
  await deleteFromDeepSeek(home, id, lent);
  assert.deepEqual([otherCopy, lentCopy].map(copy => existsSync(copy.path)), [true, false]);
});

test('a subagent\'s session goes with the one that started it on the same machine only, and one that cannot be told apart stays and is said to', async () => {
  const [own, lent] = [folder('own'), folder('remote-workspaces', '@machine', 'digest')];
  const [id, child] = [randomUUID(), randomUUID()];
  const under = { parentSession: id, delegationDepth: 1 };
  const lentParent = session(lent, id);
  const lentChild = session(lent, child, under);
  session(own, id);
  const ownChild = session(own, child, under);
  await assert.rejects(deleteFromDeepSeek(home, id, own), /留着/);
  assert.deepEqual([ownChild, lentChild, lentParent].map(copy => existsSync(copy.path)), [false, true, true]);
  assert.ok(existsSync(lentChild.cache) && existsSync(lentParent.cache), '另一份还在用标题缓存');

  // The lent one goes; the subagent's this machine kept of a session of the same id stays.
  const kept = session(own, child, under);
  await assert.rejects(deleteFromDeepSeek(home, id, lent), /留着/);
  assert.deepEqual([kept, lentChild, lentParent].map(copy => existsSync(copy.path)), [true, false, false]);
  assert.ok(existsSync(kept.cache) && !existsSync(lentParent.cache));

  // Two of this machine's own: whose the subagent's is cannot be told but by its folder.
  const other = folder('other');
  const twice = randomUUID();
  session(own, twice);
  session(other, twice);
  const [here, there, elsewhere] = [own, other, folder('elsewhere')].map(cwd => session(cwd, randomUUID(), { parentSession: twice, delegationDepth: 1 }));
  await assert.rejects(deleteFromDeepSeek(home, twice, own), /留着/);
  assert.deepEqual([here, there, elsewhere].map(copy => existsSync(copy!.path)), [false, true, true]);
});

test('a DeepSeek folder or log that cannot be read is not taken for one that is not there', { skip: process.getuid?.() === 0 }, async () => {
  const [own, other] = [folder('own'), folder('other')];
  const id = randomUUID();
  const [closed, open] = [session(own, id), session(other, id)];
  const history = deepSeekHistory(async () => ({ DSH_HOME: home }));
  const refused = async (path: string) => {
    chmodSync(path, 0);
    try {
      await assert.rejects(deleteFromDeepSeek(home, id, own), /EACCES/);
      await assert.rejects(history.list({ cwd: own, limit: 10 }), /EACCES/);
    } finally {
      chmodSync(path, 0o755);
    }
  };
  await refused(closed.path);
  // Its names can be listed, what they are cannot be asked.
  chmodSync(closed.path, 0o400);
  await assert.rejects(history.list({ cwd: own, limit: 10 }), /EACCES/);
  chmodSync(closed.path, 0o755);
  await refused(join(closed.path, 'session.v4.jsonl.zstd'));
  assert.deepEqual([there(closed), there(open)], [[true, true], [true, true]]);
});

test('what is cached of a DeepSeek session whose log is gone already goes too', async () => {
  const id = randomUUID();
  const cwd = folder('project');
  const left = session(cwd, id);
  rmSync(left.path, { recursive: true });
  await deleteFromDeepSeek(home, id, cwd);
  assert.deepEqual(there(left), [false, false]);
});

test('what DeepSeek was caching of the session when it was ended goes, whole or cut off, and another session\'s stays', async () => {
  const cwd = folder('project');
  const id = randomUUID();
  const [gone] = [session(cwd, id, { createdAt: 1798434694968 }), session(cwd, randomUUID(), { createdAt: 1798434697926 })];
  const cached = (createdAt: number, where: string) => JSON.stringify({ version: 7, record: { identity: { formatVersion: 4, createdAt, cwd: where, isSeeded: false }, rows: { title: { val: 'x' } } } });
  const unfinished = [cached(1798434694968, cwd), cached(1798434694968, cwd).slice(0, -20), cached(1798434697926, cwd), cached(1798434694968, folder('other')), ''].map(text => {
    const path = join(gone!.cache, '..', `.${randomUUID()}.tmp`);
    writeFileSync(path, text);
    return path;
  });
  await deleteFromDeepSeek(home, id, cwd);
  assert.deepEqual(unfinished.map(path => existsSync(path)), [false, false, true, true, true]);
});

test('a subagent\'s DeepSeek session is not imported by itself, as it goes with the one that started it', async () => {
  const cwd = folder('project');
  const [id, child] = [randomUUID(), randomUUID()];
  session(cwd, id);
  session(cwd, child, { parentSession: id, delegationDepth: 1 });
  const history = deepSeekHistory(async () => ({ DSH_HOME: home }));
  assert.equal((await history.read(id)).nativeId, id);
  await assert.rejects(history.read(child), /子代理/);
});

test('unfinished caching that cannot be read keeps the session, and one of two sessions made at once in a folder is left and said to', { skip: process.getuid?.() === 0 }, async () => {
  const cwd = folder('project');
  const [id, twin] = [randomUUID(), randomUUID()];
  const kept = session(cwd, id, { createdAt: 5 });
  const unfinished = join(kept.cache, '..', `.${randomUUID()}.tmp`);
  writeFileSync(unfinished, JSON.stringify({ version: 7, record: { identity: { formatVersion: 4, createdAt: 5, cwd, isSeeded: false } } }));
  chmodSync(unfinished, 0);
  await assert.rejects(deleteFromDeepSeek(home, id, cwd), /EACCES/);
  assert.deepEqual(there(kept), [true, true]);
  chmodSync(unfinished, 0o600);
  session(cwd, twin, { createdAt: 5 });
  await assert.rejects(deleteFromDeepSeek(home, id, cwd), /留着/);
  assert.ok(existsSync(unfinished) && !existsSync(kept.path));
  await deleteFromDeepSeek(home, twin, cwd);
  assert.equal(existsSync(unfinished), false);
});

test('an id that is a path, or none, deletes nothing of DeepSeek\'s', async () => {
  const kept = session(folder('project'), randomUUID());
  for (const id of ['..', '.', '../..', `../${projectKey(folder('project'))}`]) await deleteFromDeepSeek(home, id, folder('project'));
  await assert.rejects(deleteFromDeepSeek(home, '', folder('project')));
  assert.deepEqual(there(kept), [true, true]);
});

test('a DeepSeek session another process works in stays whole', async () => {
  const cwd = folder('project');
  const id = randomUUID();
  const kept = session(cwd, id);
  const holder = spawn('perl', ['-MFcntl=:flock', '-e', 'open(my $f, ">>", $ARGV[0]); flock($f, LOCK_EX); $| = 1; print "x"; <STDIN>;', join(kept.path, 'session.lock')]);
  await new Promise(resolve => holder.stdout.once('data', resolve));
  try {
    await assert.rejects(deleteFromDeepSeek(home, id, cwd), /正在用/);
    assert.deepEqual(there(kept), [true, true]);
  } finally {
    holder.stdin.end();
  }
});

test('Antigravity is asked to delete one session by its id, never without one or by a version that would take it for a message', async () => {
  const agy = join(directory.path, 'agy');
  const asked = join(directory.path, 'asked');
  // As agy 1.6.4 answers (2026-12-28).
  writeFileSync(agy, `#!/bin/sh\necho "$@" >> "${asked}"\n[ "$GONE" = 1 ] && { echo "Error: conversation \\"$4\\" not found" >&2; exit 1; }\n[ "$FAILS" = 1 ] && { echo "Error: database is locked" >&2; exit 1; }\nexit 0\n`);
  chmodSync(agy, 0o755);
  const id = randomUUID();
  const environment = { PATH: process.env.PATH };
  for (const wrong of ['', ' ', '--older-than=0d', id.slice(0, 8), `${id} ${randomUUID()}`]) await assert.rejects(deleteAntigravitySession(agy, environment, '1.6.4', wrong), /编号/);
  for (const version of ['1.5.18', null]) await assert.rejects(deleteAntigravitySession(agy, environment, version, id), /不能删除/);
  assert.equal(existsSync(asked), false);
  await deleteAntigravitySession(agy, environment, '1.6.4', id);
  await deleteAntigravitySession(agy, { ...environment, GONE: '1' }, '1.6.4', id);
  await assert.rejects(deleteAntigravitySession(agy, { ...environment, FAILS: '1' }, '1.6.4', id), /database is locked/);
  assert.deepEqual(readFileSync(asked, 'utf8').trim().split('\n'), Array(3).fill(`conversations clean --yes ${id}`));
});

test('an ACP agent deletes a session by the protocol where it offers to, else its own way, else keeps it', async () => {
  const log = join(directory.path, 'agy.log');
  const own: string[][] = [];
  const agent = (env: Record<string, string>, more: Partial<AcpAgentConfig> = {}) => new AcpDriver({
    id: 'agent', name: 'Agent', command: process.execPath, args: ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('./fake-agy.ts', import.meta.url))],
    env: { FAKE_AGY_LOG: log, ...env }, flavor: antigravityFlavor, ...more
  }, { environment: async () => process.env, hostVersion: '0', log: () => undefined });
  const deleteSession = async (id: string, cwd?: string) => { own.push([id, cwd!]); };
  assert.equal(await agent({}).deleteSession('one', '/a'), 'kept');
  assert.equal(await agent({}, { deleteSession }).deleteSession('two', '/a'), undefined);
  assert.equal(await agent({ FAKE_AGY_DELETE: '1' }, { deleteSession }).deleteSession('three', '/a'), undefined);
  assert.deepEqual(own, [['two', '/a']]);
  const deleted = readFileSync(log, 'utf8').split('\n').filter(line => line.includes('"deleteSession"')).map(line => JSON.parse(line).deleteSession.sessionId);
  assert.deepEqual(deleted, ['three']);
});

test('a branch\'s session is let go only once the process kept with it has ended, also one already told to', async () => {
  const pids: number[] = [];
  // Ends 300 ms after it is told to, as one still writing does.
  const slow = join(directory.path, 'slow.mjs');
  writeFileSync(slow, `process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300));\nprocess.stdin.on('end', () => {});\nsetInterval(() => {}, 1000);\nawait import(${JSON.stringify(new URL('./fake-agy.ts', import.meta.url).href)});\n`);
  const branches = new AcpBranches({
    id: 'agent', name: 'Agent', command: process.execPath, args: ['--disable-warning=ExperimentalWarning', slow],
    env: { FAKE_AGY_LOG: join(directory.path, 'agy.log') }, flavor: antigravityFlavor
  }, { environment: async () => process.env, hostVersion: '0', log: () => undefined, onProcess: child => pids.push(child.pid!) });
  const running = () => { try { process.kill(pids[0]!, 0); return true; } catch { return false; } };
  const { nativeId } = await branches.branch({ nativeId: 'one', conversationId: 'c', cwd: directory.path, turns: [{ nativeTurnId: null } as never], keep: 1 });
  branches.stop();
  assert.ok(running());
  await branches.release(nativeId);
  assert.equal(running(), false);
});
