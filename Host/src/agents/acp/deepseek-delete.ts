import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { copyOf, isLent, type SessionCopy } from '../session-copies.ts';
import { absent, directories, logOf, zstdFrames, type DshRecord } from './deepseek-history.ts';
import { LOCK, segment, withLock } from './deepseek-replay.ts';

interface Copy extends SessionCopy {
  id: string;
  /// The session that started it, for a subagent's.
  startedBy: string | null;
  createdAt: number | null;
}

/// Deletes a session's own folder, of the folder it was in (`copyOf`), with those of the subagents
/// it started and what `dsh-session-projection-cache` keeps of each: its title and the message that
/// gave it. DeepSeek Harness has no way of its own (0.3.0-rc.4 and 0.4.0-rc.1: “session deletion …
/// remain outside this automation surface”). Each goes holding its write lock, so one in use stays.
/// It throws when something stays because it is another machine's or cannot be told apart, once
/// the rest is gone, and before anything goes when something there cannot be read.
export async function deleteFromDeepSeek(home: string, nativeId: string, cwd?: string): Promise<void> {
  if (!nativeId) throw new Error('没有 DeepSeek 会话的编号');
  const id = segment(nativeId);
  const copies = await copiesIn(home);
  const same = copies.filter(copy => copy.id === id);
  const copy = await copyOf('DeepSeek', same, cwd);
  if (!copy) {
    if (!same.length) await forgetCached(home, id);
    return;
  }
  const left = new Set(copies);
  const unclear = new Set<string>();
  await remove(home, copy, left, unclear);
  if (unclear.size) throw new Error(`会话已删，${unclear.size} 份子代理的会话或缓存分不清是不是它的，留着`);
}

async function remove(home: string, copy: Copy, left: Set<Copy>, unclear: Set<string>): Promise<void> {
  await withLock(join(copy.path, LOCK), async () => {
    const unfinished = await unfinishedOf(home, copy);
    const twins = [...left].some(other => other !== copy && other.id === copy.id && !isLent(other));
    for (const child of [...left]) {
      if (child.startedBy === null || segment(child.startedBy) !== copy.id) continue;
      if (startedHere(copy, child, twins)) await remove(home, child, left, unclear);
      else unclear.add(child.path);
    }
    await rm(copy.path, { recursive: true, force: true });
    left.delete(copy);
    const twin = [...left].some(other => other.createdAt === copy.createdAt && other.cwd === copy.cwd);
    for (const path of unfinished) {
      if (twin) unclear.add(path);
      else await rm(path, { force: true });
    }
    // Kept by the id alone, so a copy that stays still has it.
    if (![...left].some(other => other.id === copy.id)) await forgetCached(home, copy.id);
  });
}

/// Whether a subagent's session that names `copy`'s id is of that copy: in the same folder; or, for
/// one of this machine's own with no other copy of its own (`twins`), in any that is not another
/// machine's.
function startedHere(copy: Copy, child: Copy, twins: boolean): boolean {
  if (child.cwd !== null && child.cwd === copy.cwd) return true;
  return !isLent(copy) && !isLent(child) && !twins;
}

/// What it was caching of a session when it was ended stays under a name of its own, `.<uuid>.tmp`,
/// the whole or the start of it (0.3.0-rc.4, 2026-12-28): which session's, its first words say.
async function unfinishedOf(home: string, copy: Copy): Promise<string[]> {
  if (copy.createdAt === null || copy.cwd === null) return [];
  const folder = join(home, 'storages', 'session_projcache', 'sessions');
  const identity = `"createdAt":${copy.createdAt},"cwd":${JSON.stringify(copy.cwd)},`;
  const found: string[] = [];
  for (const name of await readdir(folder).catch(absent) ?? []) {
    if (!/^\.[\da-f-]{36}\.tmp$/.test(name)) continue;
    const text = await readFile(join(folder, name), 'utf8').catch(absent);
    if (text?.slice(0, identity.length + 100).includes(identity)) found.push(join(folder, name));
  }
  return found;
}

async function forgetCached(home: string, id: string): Promise<void> {
  await rm(join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`), { force: true });
}

async function copiesIn(home: string): Promise<Copy[]> {
  const root = join(home, 'sessions');
  const copies: Copy[] = [];
  for (const folder of await directories(root)) {
    for (const id of await directories(join(root, folder))) {
      const found = await logOf(join(root, folder, id), id);
      if (!found) continue;
      const header = found.file ? await headerOf(found.file) : null;
      copies.push({
        id, path: join(root, folder, id), cwd: typeof header?.cwd === 'string' ? header.cwd : null,
        createdAt: typeof header?.createdAt === 'number' ? header.createdAt : null,
        startedBy: Number(header?.delegationDepth) > 0 && typeof header?.parentSession === 'string' ? header.parentSession : null
      });
    }
  }
  return copies;
}

/// A log's first record; null when the log is damaged, an error when it cannot be read.
async function headerOf(file: string): Promise<DshRecord | null> {
  const bytes = await readFile(file);
  try {
    return JSON.parse(zstdDecompressSync(zstdFrames(bytes)[0]!).toString('utf8').split('\n', 1)[0]!) as DshRecord;
  } catch {
    return null;
  }
}
