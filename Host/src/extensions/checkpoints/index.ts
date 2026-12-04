import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { Extension } from '../../contracts/extensions.ts';
import type { Conversation, Turn } from '../../contracts/records.ts';
import { errorText, HostError } from '../../contracts/errors.ts';
import { sweep } from './cleanup.ts';
import { familyOf, overlapNote } from './overlap.ts';

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
const MAX_FILES = 500;
const MAX_PATCH_BYTES = 1024 * 1024;
/// Files the repository does not track that are larger are left out of snapshots: videos, packages
/// and data a turn makes or downloads would fill the snapshots and make taking them time out.
const MAX_NEW_FILE_BYTES = 10 * 1024 * 1024;
/// When old snapshots are cleared (`cleanup.ts`): a while after the Host starts, then daily.
const SWEEP_FIRST_MS = 10 * 60_000;
const SWEEP_EVERY_MS = 24 * 60 * 60_000;
const IDENTITY = { GIT_AUTHOR_NAME: 'OrZen', GIT_AUTHOR_EMAIL: 'orzen@localhost', GIT_COMMITTER_NAME: 'OrZen', GIT_COMMITTER_EMAIL: 'orzen@localhost' };

interface Folders {
  /// Where git directories for chat folders live; chat folders are not repositories.
  directory: string;
  /// Folders the Host makes for chats, which get such a git directory.
  chatRoot: string;
}

/// Where a conversation's files are snapshotted: its git repository, or for a chat folder a git
/// directory the Host keeps outside it.
interface Place {
  top: string;
  git: string[];
}

interface TurnCheckpoint {
  before: string;
  after: string | null;
}

export interface ChangedFile {
  path: string;
  status: string;
  added: number | null;
  removed: number | null;
}

/// Snapshots the working directory when each turn starts and ends, in hidden refs
/// (`refs/orzen/<conversation>/<turn>/before|after`) written through a temporary index, so the
/// user's index and branches stay as they are. Each turn gets an `x.checkpoints.turn` item with
/// the files it changed; `checkpoints.diff` shows a turn's or the whole conversation's changes,
/// `checkpoints.restore` puts the files the conversation changed from a turn on back as they were
/// before it. Directories that are neither
/// a repository nor a chat folder are not snapshotted. A turn's agent is told which other
/// conversations are changing files in the same working tree (`overlap.ts`). Snapshots past their
/// time are cleared daily (`cleanup.ts`), or at once with `checkpoints.sweep`; `now` stands in for
/// the clock in tests.
export function checkpoints(options: { now?: () => number } = {}): Extension {
  const now = options.now ?? Date.now;
  const timers: NodeJS.Timeout[] = [];
  return {
    name: 'checkpoints',
    description: '每一轮开始与结束时给工作目录拍快照，可以查看改动、还原文件',
    setup(host) {
      const folders: Folders = { directory: host.paths.data, chatRoot: host.paths.chatRoot };
      // By folder: a conversation moved to another project is snapshotted, and put back, there.
      const places = new Map<string, Promise<Place | null>>();
      const placeOf = (conversation: Conversation) => {
        const cwd = resolve(conversation.cwd);
        let place = places.get(cwd);
        if (!place) places.set(cwd, place = locate(conversation, folders).catch(() => null));
        return place;
      };
      const record = (conversationId: string, turnId: string) => host.state.get<TurnCheckpoint>(turnId, conversationId);
      const describe = async (conversationId: string, turnId: string, key: string, place: Place, checkpoint: TurnCheckpoint & { after: string }) => {
        const files = await changes(place, checkpoint.before, checkpoint.after);
        host.putItem({
          conversationId, turnId, key, kind: 'x.checkpoints.turn', status: 'completed',
          data: {
            before: checkpoint.before, after: checkpoint.after, cwd: place.top, files: files.slice(0, MAX_FILES), total: files.length,
            display: {
              title: files.length ? `改动了 ${files.length} 个文件` : '没有改动文件', status: 'info',
              text: files.slice(0, 3).map(file => file.path).join('、') + (files.length > 3 ? ' 等' : ''),
              actions: files.length ? [{ label: '查看改动', method: 'checkpoints.diff', params: { conversationId, turnId } }] : []
            }
          }
        });
      };
      const fail = (step: string, conversationId: string) => (error: unknown) => {
        host.log('checkpoints.failed', { step, conversationId, error: errorText(error) });
        return null;
      };

      // Snapshots the turn's start, and tells its agent who else is changing files in that folder.
      host.hooks.turnStart(async ({ conversation, turn }) => {
        const place = await placeOf(conversation);
        if (!place) return null;
        const before = await snapshot(place, ref(conversation.id, turn.id, 'before')).catch(fail('before', conversation.id));
        if (!before) return null;
        host.state.set(turn.id, { before, after: null }, conversation.id);
        return overlapNote({
          host,
          topOf: async other => (await placeOf(other))?.top ?? null,
          turnBegan: other => {
            const running = host.read.runningTurn(other.id);
            return running ? record(other.id, running.id)?.before ?? null : null;
          },
          differ: async (from, to) => (await git(place, ['diff', '--no-renames', '--name-only', '-z', from, to])).split('\0').filter(Boolean)
        }, conversation, place.top, before).catch(fail('overlap', conversation.id));
      });

      host.on('turnEnded', (conversation, turn) => {
        const started = record(conversation.id, turn.id);
        if (!started) return;
        void (async () => {
          const place = await placeOf(conversation);
          if (!place) return;
          const after = await snapshot(place, ref(conversation.id, turn.id, 'after'));
          host.state.set(turn.id, { ...started, after }, conversation.id);
          await describe(conversation.id, turn.id, turn.id, place, { ...started, after });
        })().catch(fail('after', conversation.id));
      });

      // A fork gets its own copy of the snapshots of the turns it copied, so either conversation can
      // be deleted without the other losing them. The copied item is written again, under the key
      // it was copied with, with buttons for the fork.
      host.on('conversationForked', fork => void (async () => {
        const place = await placeOf(fork);
        if (!place) return;
        for (const turn of host.read.conversationTurns(fork.id)) {
          const original = turn.copiedFrom ? record(turn.copiedFrom.conversationId, turn.copiedFrom.turnId) : null;
          if (!original?.after) continue;
          host.state.set(turn.id, original, fork.id);
          await git(place, ['update-ref', ref(fork.id, turn.id, 'before'), original.before]);
          await git(place, ['update-ref', ref(fork.id, turn.id, 'after'), original.after]);
          await describe(fork.id, turn.id, turn.copiedFrom!.turnId, place, { before: original.before, after: original.after });
        }
      })().catch(fail('fork', fork.id)));

      host.on('conversationDeleted', conversation => void forget(conversation, folders).catch(fail('delete', conversation.id)));

      // A snapshot directory the sweep removes is made again for the next turn in its folder.
      const clear = async () => {
        const report = await sweep(host, folders.directory, gitDirectory => host.read.conversations()
          .some(other => other.status !== 'idle' && folderRepository(folders, resolve(other.cwd)) === gitDirectory), now());
        places.clear();
        host.log('checkpoints.swept', { ...report });
        return report;
      };
      timers.push(setTimeout(() => {
        void clear().catch(fail('sweep', ''));
        timers.push(setInterval(() => void clear().catch(fail('sweep', '')), SWEEP_EVERY_MS).unref());
      }, SWEEP_FIRST_MS).unref());
      /// Clears snapshots past their time now; returns what went.
      host.method('sweep', () => clear());

      /// A turn's changes (`turnId`), or the whole conversation's (first turn's start to last turn's
      /// end), as files and a patch; `path` narrows the patch to one file.
      host.method('diff', async params => {
        const conversation = host.read.requireConversation(params.conversationId);
        const place = await placeOf(conversation);
        if (!place) throw new HostError('unsupported', '这个对话的目录没有文件快照');
        const range = typeof params.turnId === 'string' ? turnRange(record(conversation.id, params.turnId))
          : conversationRange(host.read.conversationTurns(conversation.id), turn => record(conversation.id, turn.id));
        if (!range) throw new HostError('not_found', '没有这一段的快照');
        if (!await kept(place, range.before, range.after)) throw new HostError('not_found', '这一段的快照已经清理');
        const files = await changes(place, range.before, range.after);
        const patch = await git(place, ['diff', '--no-color', range.before, range.after, '--', ...(typeof params.path === 'string' ? [params.path] : [])]);
        return { files, patch: patch.length > MAX_PATCH_BYTES ? patch.slice(0, MAX_PATCH_BYTES) : patch, truncated: patch.length > MAX_PATCH_BYTES };
      });

      /// The turn's snapshot to put files back to, and where it is.
      const restorable = async (params: Record<string, unknown>) => {
        const conversation = host.read.requireConversation(params.conversationId);
        const turn = typeof params.turnId === 'string' ? host.read.turn(params.turnId) : null;
        const checkpoint = turn?.conversationId === conversation.id ? record(conversation.id, turn.id) : null;
        if (!turn || !checkpoint) throw new HostError('not_found', '没有这一轮开始时的快照');
        const place = await placeOf(conversation);
        if (!place) throw new HostError('unsupported', '这个对话的目录没有文件快照');
        if (!await kept(place, checkpoint.before)) throw new HostError('not_found', '这一轮开始时的快照已经清理');
        return { conversation, turn, place, checkpoint };
      };
      /// Files are put back only once nothing works in their folder: one waiting for an answer is in
      /// its turn too, and goes on with these files.
      const quiet = async (place: Place) => {
        const busy = await Promise.all(host.read.conversations({ includeArchived: true })
          .filter(other => other.status !== 'idle')
          .map(async other => (await placeOf(other))?.top === place.top));
        if (busy.some(Boolean)) throw new HostError('busy', '同一目录里有对话正在运行或等待批准，请先停止');
      };
      /// The files the conversation's turns from `from` on changed, as paths in the working tree,
      /// the last one's end being `now` while it has none. Other conversations' changes are left
      /// out: a turn none of them ran beside in the folder counts what its snapshots show, one they
      /// did counts only the files its agent said it changed, as the snapshots hold theirs too.
      const ownFiles = async (conversation: Conversation, place: Place, from: Turn, now: () => Promise<string>): Promise<Set<string>> => {
        const family = familyOf(host, conversation);
        const here = await Promise.all(host.read.conversations({ includeArchived: true }).filter(other => !family.has(other.id))
          .map(async other => (await placeOf(other))?.top === place.top ? other : null));
        const beside = here.flatMap(other => other ? host.read.conversationTurns(other.id) : []).flatMap(turn => {
          const span = spanOf(turn, host.read.runningTurn(turn.conversationId)?.id === turn.id);
          return span ? [span] : [];
        });
        const own = new Set<string>();
        for (const turn of host.read.conversationTurns(conversation.id).filter(entry => !entry.reverted && entry.position >= from.position)) {
          const checkpoint = record(conversation.id, turn.id);
          const span = spanOf(turn, host.read.runningTurn(conversation.id)?.id === turn.id);
          if (!checkpoint || !span) continue;
          const paths = beside.some(other => other.start <= span.end && other.end >= span.start)
            ? await inTree(place, conversation.cwd, host.read.turnItems(turn.id, 'file_change').flatMap(item => said(item.data.changes)))
            : (await changes(place, checkpoint.before, checkpoint.after ?? await now())).map(file => file.path);
          for (const path of paths) own.add(path);
        }
        return own;
      };
      /// The files the turns from `from` on changed and that differ now from before it, narrowed to
      /// `paths` when given (those the person was shown); `now` is the folder as it is, taken only
      /// once some turn changed files: a snapshot of it took 0.4 seconds (2026-12-04).
      const toPutBack = async (conversation: Conversation, place: Place, from: Turn, checkpoint: TurnCheckpoint, now: () => Promise<string>, paths: Set<string> | null) => {
        const own = await ownFiles(conversation, place, from, now);
        if (!own.size) return [];
        return (await changes(place, checkpoint.before, await now())).filter(file => own.has(file.path) && (!paths || paths.has(file.path)));
      };
      /// Puts back those files as they were before the turn; a file changed since the preview and
      /// not in it stays. The state just before is kept.
      const restore = async (conversation: Conversation, place: Place, from: Turn, checkpoint: TurnCheckpoint, paths: Set<string> | null) => {
        const saved = ref(conversation.id, `restore-${Date.now()}`, 'before');
        const now = await snapshot(place, saved);
        const files = await toPutBack(conversation, place, from, checkpoint, async () => now, paths);
        await putBack(place, checkpoint.before, files);
        return { files, saved };
      };

      /// Without `confirm`, lists the files the conversation changed from `turnId` on that putting
      /// them back as they were before it would change; with it, does so, to the files of `paths`
      /// when given (those the preview listed), once nothing works in the folder. The state just
      /// before is kept in a ref, returned as `saved`.
      host.method('restore', async params => {
        const { conversation, turn, place, checkpoint } = await restorable(params);
        if (params.confirm === true) {
          await quiet(place);
          return { ...await restore(conversation, place, turn, checkpoint, listed(params.paths)), restored: true };
        }
        let taken: Promise<string> | undefined;
        const now = () => taken ??= snapshot(place, ref(conversation.id, 'preview', 'before'));
        const files = await toPutBack(conversation, place, turn, checkpoint, now, null);
        const patch = typeof params.previewPath === 'string'
          ? await git(place, ['diff', '--no-color', await now(), checkpoint.before, '--', `:(literal)${params.previewPath}`]) : undefined;
        return { files, restored: false, saved: null,
          ...(patch !== undefined ? { patch: patch.slice(0, MAX_PATCH_BYTES), truncated: patch.length > MAX_PATCH_BYTES } : {}) };
      });

      /// Goes back to before `turnId` and puts back the files of `paths` in one step, under the
      /// conversation's lock: neither happens without the other. With `text`, it is sent next. With
      /// no files to put back, others working in the folder do not keep it from going back.
      host.method('startOver', async (params, context) => {
        const { conversation, turn, place, checkpoint } = await restorable(params);
        const paths = listed(params.paths);
        if (paths?.size) await quiet(place);
        let restored: { files: ChangedFile[]; saved: string | null } = { files: [], saved: null };
        const message = typeof params.text === 'string'
          ? { text: params.text, ...(Array.isArray(params.attachmentIds) ? { attachmentIds: params.attachmentIds.map(String) } : {}) } : undefined;
        const rewound = await host.rewind(conversation.id, String(params.turnId), context.user, {
          ...(message ? { message } : {}),
          first: async () => { if (paths?.size) restored = await restore(conversation, place, turn, checkpoint, paths); }
        });
        return { ...rewound, ...restored };
      });
    },
    async stop() {
      for (const timer of timers.splice(0)) clearTimeout(timer);
    }
  };
}

async function locate(conversation: Conversation, folders: Folders): Promise<Place | null> {
  const top = await run('git', ['-C', conversation.cwd, 'rev-parse', '--show-toplevel'], { timeout: GIT_TIMEOUT_MS })
    .then(({ stdout }) => stdout.trim(), () => null);
  if (top) return { top, git: ['-C', top] };
  const root = resolve(folders.chatRoot);
  const cwd = resolve(conversation.cwd);
  if (!cwd.startsWith(`${root}${sep}`)) return null;
  // Named by the folder, so a forked conversation shares the snapshots of the folder it works in.
  const gitDirectory = folderRepository(folders, cwd);
  await mkdir(folders.directory, { recursive: true });
  await run('git', ['init', '--bare', '-q', gitDirectory], { timeout: GIT_TIMEOUT_MS });
  return { top: cwd, git: ['--git-dir', gitDirectory, '--work-tree', cwd] };
}

async function git(place: Place, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const { stdout } = await run('git', [...place.git, ...args], { cwd: place.top, env, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

/// Commits the working tree as it is, ignored files left out, and points `name` at it. The
/// temporary index starts from the user's, so unchanged files are not read again.
async function snapshot(place: Place, name: string): Promise<string> {
  const index = join(tmpdir(), `orzen-index-${randomUUID()}`);
  const pathspec = `${index}-paths`;
  const env = { ...process.env, ...IDENTITY, GIT_INDEX_FILE: index };
  try {
    const own = await git(place, ['rev-parse', '--git-path', 'index']).then(path => resolve(place.top, path.trim()), () => null);
    // The copy keeps the index's time: git looks again at files changed in the same second as it
    // was written, which it could not tell from a copy made later.
    const copied = own ? await copyFile(own, index).then(async () => {
      const { atime, mtime } = await stat(own);
      await utimes(index, atime, mtime);
      return true;
    }, () => false) : false;
    if (!copied) {
      const head = await git(place, ['rev-parse', '--verify', '-q', 'HEAD'], env).then(() => true, () => false);
      await git(place, head ? ['read-tree', 'HEAD'] : ['read-tree', '--empty'], env);
    }
    const large = await largeNewFiles(place, env);
    if (large.length) {
      await writeFile(pathspec, ['.', ...large.map(path => `:(exclude,literal)${path}`)].join('\0'));
      await git(place, ['add', '-A', `--pathspec-from-file=${pathspec}`, '--pathspec-file-nul'], env);
    } else {
      await git(place, ['add', '-A', '--', '.'], env);
    }
    const tree = (await git(place, ['write-tree'], env)).trim();
    const commit = (await git(place, ['commit-tree', tree, '-m', `orzen ${name}`], env)).trim();
    await git(place, ['update-ref', name, commit], env);
    return commit;
  } finally {
    await Promise.all([rm(index, { force: true }), rm(pathspec, { force: true })]);
  }
}

/// Files the snapshot's index does not have, ignored ones left out, over `MAX_NEW_FILE_BYTES`.
async function largeNewFiles(place: Place, env: NodeJS.ProcessEnv): Promise<string[]> {
  const large: string[] = [];
  for (const path of (await git(place, ['ls-files', '--others', '--exclude-standard', '-z'], env)).split('\0').filter(Boolean)) {
    const info = await stat(join(place.top, path)).catch(() => null);
    if (info?.isFile() && info.size > MAX_NEW_FILE_BYTES) large.push(path);
  }
  return large;
}

/// Whether the snapshots are still there: clearing them, or git's own, may have taken them away.
async function kept(place: Place, ...commits: string[]): Promise<boolean> {
  const found = await Promise.all(commits.map(commit => git(place, ['cat-file', '-e', `${commit}^{commit}`]).then(() => true, () => false)));
  return found.every(Boolean);
}

async function changes(place: Place, from: string, to: string): Promise<ChangedFile[]> {
  const [statuses, counts] = await Promise.all([
    git(place, ['diff', '--no-renames', '--name-status', '-z', from, to]),
    git(place, ['diff', '--no-renames', '--numstat', '-z', from, to])
  ]);
  const lines = new Map<string, { added: number | null; removed: number | null }>();
  for (const entry of counts.split('\0').filter(Boolean)) {
    const [added, removed, ...path] = entry.split('\t');
    lines.set(path.join('\t'), { added: added === '-' ? null : Number(added), removed: removed === '-' ? null : Number(removed) });
  }
  const parts = statuses.split('\0').filter(Boolean);
  const files: ChangedFile[] = [];
  for (let index = 0; index + 1 < parts.length; index += 2) {
    const path = parts[index + 1]!;
    files.push({ path, status: parts[index]!, ...(lines.get(path) ?? { added: null, removed: null }) });
  }
  return files;
}

/// Files added since `commit` are removed; the others are written back from it, through a
/// temporary index.
async function putBack(place: Place, commit: string, files: ChangedFile[]): Promise<void> {
  for (const file of files.filter(entry => entry.status === 'A')) await rm(join(place.top, file.path), { force: true });
  const paths = files.filter(entry => entry.status !== 'A').map(entry => entry.path);
  if (!paths.length) return;
  const index = join(tmpdir(), `orzen-index-${randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    await git(place, ['read-tree', commit], env);
    for (let start = 0; start < paths.length; start += 200) {
      await git(place, ['checkout-index', '-f', '--', ...paths.slice(start, start + 200)], env);
    }
  } finally {
    await rm(index, { force: true });
  }
}

/// Removes the conversation's refs; a chat folder's git directory goes once no conversation has
/// snapshots in it.
async function forget(conversation: Conversation, folders: Folders): Promise<void> {
  const place = await locate(conversation, folders).catch(() => null);
  if (!place) return;
  // The references are in the git directory, which these commands reach from anywhere: a chat's
  // folder may be gone before its conversation is.
  const refs: Place = { ...place, top: tmpdir() };
  const names = (await git(refs, ['for-each-ref', '--format=%(refname)', `refs/orzen/${conversation.id}/`])).split('\n').filter(Boolean);
  for (const name of names) await git(refs, ['update-ref', '-d', name]);
  const own = folderRepository(folders, place.top);
  if (place.git.includes(own) && !(await git(refs, ['for-each-ref', '--count=1', 'refs/orzen/'])).trim()) {
    await rm(own, { recursive: true, force: true });
  }
}

function folderRepository(folders: Folders, folder: string): string {
  return join(folders.directory, `${createHash('sha256').update(folder).digest('hex').slice(0, 16)}.git`);
}

/// When a turn ran, `running` while it still does; null for one that never started.
function spanOf(turn: Turn, running: boolean): { start: number; end: number } | null {
  if (!turn.startedAt) return null;
  const start = Date.parse(turn.startedAt);
  return { start, end: turn.completedAt ? Date.parse(turn.completedAt) : running ? Infinity : start };
}

/// The paths of a `file_change` item's changes.
function said(changes: unknown): string[] {
  return Array.isArray(changes) ? changes.map(change => String((change as { path?: unknown })?.path ?? '')).filter(Boolean) : [];
}

/// The paths an agent gave, absolute or from its working directory `cwd`, as paths in the working
/// tree; those outside it are left out. The tree's top is the real path, `cwd` may not be.
async function inTree(place: Place, cwd: string, paths: string[]): Promise<string[]> {
  if (!paths.length) return [];
  const base = resolve(cwd);
  const below = relative(place.top, await realpath(base).catch(() => base));
  const within = (from: string, path: string) => {
    const inside = relative(from, path);
    return inside && !inside.startsWith('..') && !isAbsolute(inside) ? inside : null;
  };
  return paths.flatMap(path => {
    const absolute = resolve(base, path);
    const inside = within(place.top, absolute) ?? (within(base, absolute) === null ? null : join(below, within(base, absolute)!));
    return inside ? [inside.split(sep).join('/')] : [];
  });
}

function listed(paths: unknown): Set<string> | null {
  return Array.isArray(paths) ? new Set(paths.map(String)) : null;
}

function ref(conversationId: string, turnId: string, side: 'before' | 'after'): string {
  return `refs/orzen/${conversationId}/${turnId}/${side}`;
}

function turnRange(checkpoint: TurnCheckpoint | null): { before: string; after: string } | null {
  return checkpoint?.after ? { before: checkpoint.before, after: checkpoint.after } : null;
}

/// From the start of the first turn that counts to the end of the last one.
function conversationRange(turns: Turn[], record: (turn: Turn) => TurnCheckpoint | null): { before: string; after: string } | null {
  const counted = turns.filter(turn => !turn.reverted).map(record).filter((entry): entry is TurnCheckpoint => Boolean(entry));
  const first = counted[0];
  const last = [...counted].reverse().find(entry => entry.after);
  return first && last?.after ? { before: first.before, after: last.after } : null;
}

export default checkpoints;
