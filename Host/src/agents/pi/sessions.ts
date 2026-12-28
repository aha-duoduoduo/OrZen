import { mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { copyOf, type SessionCopy } from '../session-copies.ts';

export function agentDirectory(environment: NodeJS.ProcessEnv): string {
  return environment.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
}

/// A session's file, the one place a session is found by its id (`copyOf`): of this machine's own,
/// or, with a folder kept for another machine (`cwd`), the one of that folder.
export async function findSession(directory: string, nativeId: string, cwd?: string): Promise<string | null> {
  return (await copyOf('Pi', await copiesOf(directory, nativeId), cwd))?.path ?? null;
}

async function copiesOf(directory: string, nativeId: string): Promise<SessionCopy[]> {
  const copies: SessionCopy[] = [];
  for (const folder of await readdir(directory).catch(() => [] as string[])) {
    for (const name of await readdir(join(directory, folder)).catch(() => [] as string[])) {
      if (name.endsWith(`_${nativeId}.jsonl`)) copies.push({ path: join(directory, folder, name), cwd: await headerOf(join(directory, folder, name)).catch(() => null) });
    }
  }
  return copies;
}

async function headerOf(path: string): Promise<string | null> {
  const text = await readFile(path, 'utf8');
  const end = text.indexOf('\n');
  const header = JSON.parse(end < 0 ? text : text.slice(0, end)) as { cwd?: unknown };
  return typeof header.cwd === 'string' ? header.cwd : null;
}

export function sessionFolder(directory: string, cwd: string): string {
  return join(directory, `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);
}

export async function deleteSession(directory: string, nativeId: string, cwd?: string): Promise<void> {
  const copy = await copyOf('Pi', await copiesOf(directory, nativeId), cwd);
  if (copy) await rm(copy.path, { force: true });
}

export async function moveSession(directory: string, nativeId: string, given: string, from?: string): Promise<void> {
  const cwd = await realpath(given).catch(() => given);
  const copies = await copiesOf(directory, nativeId);
  const path = (await copyOf('Pi', copies, from))?.path;
  if (!path) throw new Error('找不到这个 Pi 会话');
  const target = join(sessionFolder(directory, cwd), basename(path));
  if (copies.some(copy => copy.path !== path && dirname(copy.path) === sessionFolder(directory, cwd))) throw new Error('要移去的文件夹里已经有这个 Pi 会话');
  const text = await readFile(path, 'utf8');
  const end = text.indexOf('\n');
  const header = JSON.parse(end < 0 ? text : text.slice(0, end)) as Record<string, unknown>;
  if (header.type !== 'session') throw new Error('Pi 会话文件的开头不对');
  await mkdir(sessionFolder(directory, cwd), { recursive: true });
  await writeFile(target, JSON.stringify({ ...header, cwd }) + (end < 0 ? '\n' : text.slice(end)));
  if (target !== path) await rm(path, { force: true });
}
