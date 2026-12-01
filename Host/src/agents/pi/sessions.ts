import { mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

// Pi's session files: `sessions/` holds one folder per working directory, named for it, and one
// JSONL file per session, whose first line says the folder it runs in. Pi resumes a session ID
// only from the folder of the directory it starts in; elsewhere it starts a new, empty one.

/// Pi's configuration folder; sessions are under `sessions/`.
export function agentDirectory(environment: NodeJS.ProcessEnv): string {
  return environment.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
}

/// The session's file, found by its ID in any folder.
export async function findSession(directory: string, nativeId: string): Promise<string | null> {
  for (const folder of await readdir(directory).catch(() => [] as string[])) {
    const name = (await readdir(join(directory, folder)).catch(() => [] as string[])).find(file => file.endsWith(`_${nativeId}.jsonl`));
    if (name) return join(directory, folder, name);
  }
  return null;
}

/// The folder Pi keeps a working directory's sessions in, named as Pi names it.
export function sessionFolder(directory: string, cwd: string): string {
  return join(directory, `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);
}

export async function deleteSession(directory: string, nativeId: string): Promise<void> {
  const path = await findSession(directory, nativeId);
  if (path) await rm(path, { force: true });
}

/// Into the folder of `cwd`, its first line saying it runs there.
export async function moveSession(directory: string, nativeId: string, given: string): Promise<void> {
  // Pi names the folder for the path it runs in, symbolic links resolved.
  const cwd = await realpath(given).catch(() => given);
  const path = await findSession(directory, nativeId);
  if (!path) throw new Error('找不到这个 Pi 会话');
  const target = join(sessionFolder(directory, cwd), basename(path));
  const text = await readFile(path, 'utf8');
  const end = text.indexOf('\n');
  const header = JSON.parse(end < 0 ? text : text.slice(0, end)) as Record<string, unknown>;
  if (header.type !== 'session') throw new Error('Pi 会话文件的开头不对');
  await mkdir(sessionFolder(directory, cwd), { recursive: true });
  await writeFile(target, JSON.stringify({ ...header, cwd }) + (end < 0 ? '\n' : text.slice(end)));
  if (target !== path) await rm(path, { force: true });
}
