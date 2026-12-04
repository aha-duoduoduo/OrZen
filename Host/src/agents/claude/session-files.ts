import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

// Where Claude Code keeps its session records, and moving and deleting them.

/// Claude Code's own folder, as the environment it runs in names it: `home` in the functions here.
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

/// Deletes a session's record with what Claude Code keeps beside it: its subagents' records,
/// the files it can undo, its environment.
export async function deleteSessionRecord(home: string, nativeId: string): Promise<void> {
  await settled(nativeId);
  const file = await sessionFile(home, nativeId);
  const beside = [join(home, 'file-history', nativeId), join(home, 'session-env', nativeId)];
  if (file) beside.unshift(file, join(dirname(file), nativeId));
  for (const path of beside) await rm(path, { recursive: true, force: true });
}

/// Moves a session's record, with its subagents' records, to the projects folder of `cwd`, where
/// Claude Code looks for it when it resumes there.
export async function moveSessionRecord(home: string, nativeId: string, cwd: string): Promise<void> {
  await settled(nativeId);
  const file = await sessionFile(home, nativeId);
  if (!file) throw new Error('找不到这个 Claude Code 会话');
  // Claude Code names the folder for the path it runs in, symbolic links resolved.
  const target = projectFolder(home, await realpath(cwd).catch(() => cwd));
  if (dirname(file) === target) return;
  await mkdir(target, { recursive: true });
  // The subagents first: where the record is says whether the move is done, so one that failed
  // after them is done by moving again.
  await rename(join(dirname(file), nativeId), join(target, nativeId)).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
  await rename(file, join(target, basename(file)));
}

/// Where a session's record is: in the projects folder of the folder it ran in, found by its ID.
export async function sessionFile(home: string, nativeId: string): Promise<string | null> {
  const projects = join(home, 'projects');
  for (const folder of await readdir(projects).catch(() => [] as string[])) {
    const file = join(projects, folder, `${nativeId}.jsonl`);
    if (await stat(file).then(info => info.isFile(), () => false)) return file;
  }
  return null;
}

/// The name Claude Code last gave the session itself; null when it has given none.
export async function aiTitle(home: string, nativeId: string): Promise<string | null> {
  const file = await sessionFile(home, nativeId);
  if (!file) return null;
  const line = (await readFile(file, 'utf8')).split('\n').findLast(entry => entry.includes('"type":"ai-title"'));
  const title = line ? (JSON.parse(line) as { aiTitle?: unknown }).aiTitle : null;
  return typeof title === 'string' && title.trim() ? title.trim() : null;
}

/// The call that started one of a session's subagents, as Claude Code notes it beside the
/// session's record (`record`, the session's file) when the subagent starts.
export function subagentCall(record: string, taskId: string): string | null {
  if (!/^[\w-]+$/.test(taskId)) return null;
  try {
    const meta = JSON.parse(readFileSync(join(record.replace(/\.jsonl$/, ''), 'subagents', `agent-${taskId}.meta.json`), 'utf8')) as { toolUseId?: unknown };
    return typeof meta.toolUseId === 'string' ? meta.toolUseId : null;
  } catch {
    return null;
  }
}
