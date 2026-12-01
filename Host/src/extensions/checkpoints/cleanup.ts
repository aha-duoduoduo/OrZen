import { execFile } from 'node:child_process';
import { readdir, rm, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { HostApi } from '../../contracts/extensions.ts';
import type { Conversation } from '../../contracts/records.ts';
import { errorText } from '../../contracts/errors.ts';

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
/// How long snapshots are kept (docs/host.md#checkpoints).
export const RETENTION = {
  /// A turn's snapshots, from when the newest of them was taken.
  turnMs: 30 * DAY_MS,
  /// Every snapshot of a conversation archived this long ago.
  archivedMs: 7 * DAY_MS,
  /// A preview's snapshot, and files a git command left when it was stopped part way.
  scratchMs: HOUR_MS
};
const GIT_TIMEOUT_MS = 60_000;
const GC_TIMEOUT_MS = 10 * 60_000;

export interface SweepReport {
  /// Snapshot refs removed, in the Host's own snapshot directories and in repositories.
  refs: number;
  /// The Host's own snapshot directories removed whole.
  directories: number;
  /// Bytes of files git commands left behind when stopped.
  leftBytes: number;
}

interface Group {
  conversationId: string;
  name: string;
  refs: string[];
  newest: number;
}

/// Removes snapshots past `RETENTION`. In the Host's own snapshot directories (chat folders) the
/// space is taken back at once and a directory with nothing left goes, unless `inUse` says a
/// running conversation works in it; in a repository only the refs go, and git's own clean-up
/// takes the space back later. A turn's record goes with its snapshots.
export async function sweep(host: HostApi, directory: string, inUse: (gitDirectory: string) => boolean, now = Date.now()): Promise<SweepReport> {
  const report: SweepReport = { refs: 0, directories: 0, leftBytes: 0 };
  const own = (await readdir(directory).catch(() => [] as string[])).filter(name => name.endsWith('.git')).map(name => join(directory, name));
  // One directory failing, a ref locked by the user's own git say, leaves the others to go on.
  const failed = (gitDirectory: string) => (error: unknown) => host.log('checkpoints.sweep.failed', { gitDirectory, error: errorText(error) });
  for (const gitDirectory of own) {
    await (async () => {
      const removed = await expire(host, gitDirectory, true, now);
      report.refs += removed;
      report.leftBytes += await removeLeftovers(join(gitDirectory, 'objects'), now);
      const left = (await git(gitDirectory, ['for-each-ref', '--count=1', 'refs/orzen/'])).trim();
      if (!left && !inUse(gitDirectory)) {
        await rm(gitDirectory, { recursive: true, force: true });
        report.directories += 1;
      } else if (removed) {
        // Objects written in the last hour may belong to a snapshot being taken now.
        await git(gitDirectory, ['gc', '--quiet', '--prune=1.hour.ago'], GC_TIMEOUT_MS);
      }
    })().catch(failed(gitDirectory));
  }
  for (const gitDirectory of await repositories(host)) {
    report.refs += await expire(host, gitDirectory, false, now).catch(error => (failed(gitDirectory)(error), 0));
  }
  return report;
}

/// Removes the expired refs of one git directory; returns how many.
async function expire(host: HostApi, gitDirectory: string, own: boolean, now: number): Promise<number> {
  const groups = new Map<string, Group>();
  const listing = await git(gitDirectory, ['for-each-ref', '--format=%(refname)%09%(committerdate:unix)', 'refs/orzen/']);
  for (const line of listing.split('\n').filter(Boolean)) {
    const [refname = '', time = '0'] = line.split('\t');
    const [, , conversationId = '', ...rest] = refname.split('/');
    const name = rest.slice(0, -1).join('/');
    const key = `${conversationId}/${name}`;
    const group = groups.get(key) ?? { conversationId, name, refs: [], newest: 0 };
    group.refs.push(refname);
    group.newest = Math.max(group.newest, Number(time) * 1000);
    groups.set(key, group);
  }
  const expired = [...groups.values()].filter(group => isExpired(host, group, own, now));
  if (!expired.length) return 0;
  await git(gitDirectory, ['update-ref', '--stdin'], GIT_TIMEOUT_MS, expired.flatMap(group => group.refs.map(ref => `delete ${ref}\n`)).join(''));
  for (const group of expired) {
    if (host.read.conversation(group.conversationId)) host.state.set(group.name, null, group.conversationId);
  }
  return expired.reduce((count, group) => count + group.refs.length, 0);
}

/// A conversation this Host does not know only expires by age in a repository: another Host on
/// this machine, a test one say, may keep snapshots there.
function isExpired(host: HostApi, group: Group, own: boolean, now: number): boolean {
  if (group.name === 'preview') return now - group.newest > RETENTION.scratchMs;
  const conversation = host.read.conversation(group.conversationId);
  if (!conversation || conversation.deletedAt) return own || now - group.newest > RETENTION.turnMs;
  const archivedAt = topOf(host, conversation).archivedAt;
  if (archivedAt && now - Date.parse(archivedAt) > RETENTION.archivedMs) return true;
  return now - group.newest > RETENTION.turnMs;
}

/// A conversation started under another is archived with it.
function topOf(host: HostApi, conversation: Conversation): Conversation {
  let top = conversation;
  for (let parent = top.parentId ? host.read.conversation(top.parentId) : null; parent; parent = parent.parentId ? host.read.conversation(parent.parentId) : null) top = parent;
  return top;
}

/// The git directories (shared by a repository's worktrees) of the repositories conversations work in.
async function repositories(host: HostApi): Promise<string[]> {
  const chatRoot = resolve(host.paths.chatRoot);
  const folders = new Set(host.read.conversations({ includeArchived: true }).map(conversation => resolve(conversation.cwd)));
  const found = new Set<string>();
  for (const folder of folders) {
    if (folder.startsWith(`${chatRoot}${sep}`)) continue;
    const common = await run(['-C', folder, 'rev-parse', '--path-format=absolute', '--git-common-dir']).then(out => out.trim(), () => null);
    if (common) found.add(common);
  }
  return [...found];
}

/// Files named `tmp_*` that a git command stopped part way left under `objects`, older than an hour.
async function removeLeftovers(objects: string, now: number): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(objects, { recursive: true }).catch(() => [] as string[])) {
    if (!entry.split(sep).pop()!.startsWith('tmp_')) continue;
    const path = join(objects, entry);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || now - info.mtimeMs < RETENTION.scratchMs) continue;
    await rm(path, { force: true });
    bytes += info.size;
  }
  return bytes;
}

function git(gitDirectory: string, args: string[], timeout = GIT_TIMEOUT_MS, input?: string): Promise<string> {
  return run(['--git-dir', gitDirectory, ...args], timeout, input);
}

/// git with `input` on its standard input. A git that stops before it has read all of it (it
/// failed, or its time ran out) closes the pipe under the write: that is told by how git ended,
/// in the callback, and heard here, not left to stop the Host (2026-11-28 14:50, EPIPE).
export function run(args: string[], timeout = GIT_TIMEOUT_MS, input?: string): Promise<string> {
  return new Promise((done, fail) => {
    const child = execFile('git', args, { timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => error ? fail(error) : done(stdout));
    child.stdin?.on('error', error => {
      if ((error as NodeJS.ErrnoException).code !== 'EPIPE') fail(error);
    });
    child.stdin?.end(input ?? '');
  });
}
