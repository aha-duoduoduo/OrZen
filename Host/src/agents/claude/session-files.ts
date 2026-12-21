import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, open, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { REMOTE_WORKSPACES } from '../../contracts/remote-channel.ts';

export function claudeHome(environment: NodeJS.ProcessEnv): string {
  return environment.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
}

/// The projects folder Claude Code keeps a folder's sessions in, named as Claude Code names it:
/// every character but a letter or digit as a dash, and a long name cut with a hash of the path.
export function projectFolder(home: string, cwd: string): string {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length <= 200) return join(home, 'projects', name);
  let hash = 0;
  for (let index = 0; index < cwd.length; index++) hash = (hash << 5) - hash + cwd.charCodeAt(index) | 0;
  return join(home, 'projects', `${name.slice(0, 200)}-${Math.abs(hash).toString(36)}`);
}

/// Until no Claude Code runs the session (it is on the command line of the one that does), for at
/// most `waitMs`: one just closed still writes its last lines on the way out, which would bring
/// back a record moved or deleted.
export async function settled(nativeId: string, waitMs = 4_000): Promise<void> {
  const running = () => new Promise<boolean>(resolve => {
    execFile('pgrep', ['-f', nativeId], error => resolve(!error));
  });
  for (const deadline = Date.now() + waitMs; Date.now() < deadline && await running();) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/// Deletes the record of a session, the one of the folder it was in (`cwd`) where there are
/// copies of it: what they share by its id (file history, environment) only with the last.
export async function deleteSessionRecord(home: string, nativeId: string, cwd?: string): Promise<void> {
  await settled(nativeId);
  const copies = await sessionFiles(home, nativeId);
  const file = await sessionFile(home, nativeId, cwd);
  if (!file) return;
  const paths = [file, join(dirname(file), nativeId)];
  if (copies.length === 1) paths.push(join(home, 'file-history', nativeId), join(home, 'session-env', nativeId));
  for (const path of paths) await rm(path, { recursive: true, force: true });
}

export async function moveSessionRecord(home: string, nativeId: string, cwd: string, from?: string): Promise<void> {
  await settled(nativeId);
  const file = await sessionFile(home, nativeId, from);
  if (!file) throw new Error('找不到这个 Claude Code 会话');
  const target = projectFolder(home, await realpath(cwd).catch(() => cwd));
  if (dirname(file) === target) return;
  for (const path of [join(target, basename(file)), join(target, nativeId)]) {
    if (await stat(path).then(() => true, () => false)) throw new Error('要移去的文件夹里已经有这个 Claude Code 会话');
  }
  await mkdir(target, { recursive: true });
  // The subagents first: where the record is says whether the move is done, so one that failed
  // after them is done by moving again.
  await rename(join(dirname(file), nativeId), join(target, nativeId)).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
  await rename(file, join(target, basename(file)));
}

/// The copy of a session's record of the folder it was in (`cwd`), or its only one. One kept for
/// another machine (`lentFolder`) is taken only when its folder is named, and never stands in for
/// one of this machine's own. It throws when there are several and none of that folder, as which
/// one is meant cannot be told.
async function copyOf(home: string, copies: string[], cwd?: string): Promise<string | null> {
  const real = cwd ? await realpath(cwd).catch(() => cwd) : null;
  if (real && lentFolder(real)) return copies.find(file => dirname(file) === projectFolder(home, real)) ?? null;
  const own = await ownCopies(copies);
  const there = real ? own.find(file => dirname(file) === projectFolder(home, real)) : undefined;
  if (there) return there;
  if (own.length > 1) throw new Error('这个 Claude Code 会话有不止一份，分不清是哪一份');
  return own[0] ?? null;
}

/// Whether this machine has a session of its own of that id, not one kept for another machine.
async function ownCopies(copies: string[]): Promise<string[]> {
  const own: string[] = [];
  for (const file of copies) if (!lentFolder(await recordedFolder(file) ?? dirname(file))) own.push(file);
  return own;
}

/// A folder a session runs in for another machine: Claude Code names a project's folder after its
/// path, so the projects folder of one says so too.
function lentFolder(folder: string): boolean {
  return folder.includes(`${sep}${REMOTE_WORKSPACES}${sep}`) || basename(folder).includes(`-${REMOTE_WORKSPACES}-`);
}

/// The folder a record says its session ran in, from its first lines.
async function recordedFolder(file: string): Promise<string | null> {
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const buffer = Buffer.alloc(256 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    for (const line of buffer.subarray(0, bytesRead).toString('utf8').split('\n')) {
      try {
        const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
        if (typeof cwd === 'string' && cwd) return cwd;
      } catch {
        continue;
      }
    }
    return null;
  } finally {
    await handle.close();
  }
}

async function sessionFiles(home: string, nativeId: string): Promise<string[]> {
  const projects = join(home, 'projects');
  const files: string[] = [];
  for (const folder of await readdir(projects).catch(() => [] as string[])) {
    const file = join(projects, folder, `${nativeId}.jsonl`);
    if (await stat(file).then(info => info.isFile(), () => false)) files.push(file);
  }
  return files;
}

/// The record of a session, the one place a session is found by its id (`copyOf`): of this
/// machine's own, or, with a folder kept for another machine (`cwd`), the one of that folder.
export async function sessionFile(home: string, nativeId: string, cwd?: string): Promise<string | null> {
  return copyOf(home, await sessionFiles(home, nativeId), cwd);
}

/// A session's record (`sessionFile`) with the folder Claude Code finds that one by: the one
/// asked for or the one it ran in, whichever its projects folder is named after. Asked by that
/// folder, Claude Code reads the same record; asked without one, it takes the first of any folder.
export async function sessionPlace(home: string, nativeId: string, cwd?: string): Promise<{ file: string; folder: string } | null> {
  const file = await sessionFile(home, nativeId, cwd);
  if (!file) return null;
  for (const folder of [cwd, await recordedFolder(file)]) {
    if (!folder) continue;
    const real = await realpath(folder).catch(() => folder);
    if (projectFolder(home, folder) === dirname(file) || projectFolder(home, real) === dirname(file)) return { file, folder };
  }
  return null;
}

export async function aiTitle(home: string, nativeId: string, cwd: string): Promise<string | null> {
  const file = await sessionFile(home, nativeId, cwd);
  if (!file) return null;
  const line = (await readFile(file, 'utf8')).split('\n').findLast(entry => entry.includes('"type":"ai-title"'));
  const title = line ? (JSON.parse(line) as { aiTitle?: unknown }).aiTitle : null;
  return typeof title === 'string' && title.trim() ? title.trim() : null;
}

export function subagentCall(record: string, taskId: string): string | null {
  if (!/^[\w-]+$/.test(taskId)) return null;
  try {
    const meta = JSON.parse(readFileSync(join(record.replace(/\.jsonl$/, ''), 'subagents', `agent-${taskId}.meta.json`), 'utf8')) as { toolUseId?: unknown };
    return typeof meta.toolUseId === 'string' ? meta.toolUseId : null;
  } catch {
    return null;
  }
}
