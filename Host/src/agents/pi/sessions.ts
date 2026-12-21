import { mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { REMOTE_WORKSPACES } from '../../contracts/remote-channel.ts';

export function agentDirectory(environment: NodeJS.ProcessEnv): string {
  return environment.PI_CODING_AGENT_DIR ?? join(homedir(), '.pi', 'agent');
}

/// A session's file, the one place a session is found by its id (`copyOf`): of this machine's own,
/// or, with a folder kept for another machine (`cwd`), the one of that folder.
export async function findSession(directory: string, nativeId: string, cwd?: string): Promise<string | null> {
  return (await copyOf(await copiesOf(directory, nativeId), cwd))?.path ?? null;
}

interface Copy {
  path: string;
  cwd: string | null;
}

async function copiesOf(directory: string, nativeId: string): Promise<Copy[]> {
  const copies: Copy[] = [];
  for (const folder of await readdir(directory).catch(() => [] as string[])) {
    for (const name of await readdir(join(directory, folder)).catch(() => [] as string[])) {
      if (name.endsWith(`_${nativeId}.jsonl`)) copies.push({ path: join(directory, folder, name), cwd: await headerOf(join(directory, folder, name)).catch(() => null) });
    }
  }
  return copies;
}

/// The copy of a session of the folder it was in (`cwd`, as its header says), or its only one. One
/// kept for another machine (`lentFolder`) is taken only when its folder is named, and never stands
/// in for one of this machine's own. It throws when there are several and none of that folder, as
/// which one is meant cannot be told.
async function copyOf(copies: Copy[], cwd?: string): Promise<Copy | null> {
  const real = cwd ? await realpath(cwd).catch(() => cwd) : null;
  const of = (copy: Copy) => copy.cwd !== null && (copy.cwd === cwd || copy.cwd === real);
  if (real && lentFolder(real)) return copies.find(of) ?? null;
  const own = copies.filter(copy => !lentFolder(copy.cwd ?? basename(dirname(copy.path))));
  const there = own.filter(of);
  if (there.length === 1) return there[0]!;
  if (own.length > 1) throw new Error('这个 Pi 会话有不止一份，分不清是哪一份');
  return own[0] ?? null;
}

/// A folder a session runs in for another machine; Pi names a session's folder after its path.
function lentFolder(folder: string): boolean {
  return folder.includes(`${sep}${REMOTE_WORKSPACES}${sep}`) || folder.includes(`-${REMOTE_WORKSPACES}-`);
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
  const copy = await copyOf(await copiesOf(directory, nativeId), cwd);
  if (copy) await rm(copy.path, { force: true });
}

export async function moveSession(directory: string, nativeId: string, given: string, from?: string): Promise<void> {
  const cwd = await realpath(given).catch(() => given);
  const copies = await copiesOf(directory, nativeId);
  const path = (await copyOf(copies, from))?.path;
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
