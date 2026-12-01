import { randomUUID } from 'node:crypto';
import { chmod, lstat, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { HostError } from '../../contracts/errors.ts';
import type { ConversationKind } from '../../contracts/records.ts';

/// Replaces a file all at once: a reader sees the old content or the new one, never part of it.
/// The content goes to a hidden file beside it first, taken away again when the write fails.
/// `mode` is the new file's permissions exactly, whatever the umask; a file that holds keys is
/// never readable by others on the way.
export async function replaceFile(path: string, data: string | Uint8Array, mode?: number): Promise<void> {
  const partial = join(dirname(path), `.${basename(path)}.${randomUUID()}.part`);
  try {
    await writeFile(partial, data, { mode: mode ?? 0o666 });
    if (mode !== undefined) await chmod(partial, mode);
    await rename(partial, path);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

/// Puts the folder `incoming` in place of `target`: what was there is set aside until the new one
/// is in, and put back when it cannot be; then `remove` takes it away.
export async function replaceFolder(incoming: string, target: string, remove = (path: string) => rm(path, { recursive: true, force: true })): Promise<void> {
  const aside = join(dirname(target), `.${basename(target)}.${randomUUID()}.old`);
  const had = Boolean(await lstat(target).catch(() => null));
  if (had) await rename(target, aside);
  try {
    await rename(incoming, target);
  } catch (error) {
    if (had) await rename(aside, target);
    throw error;
  }
  if (had) await remove(aside);
}

/// A name that stands for one entry of a folder, as an app sends it: not empty, with no separator,
/// and not hidden.
export function entryName(value: unknown): string {
  if (typeof value !== 'string' || !value || value.includes('/') || value.includes('\\') || value.startsWith('.')) throw new HostError('invalid', '名称不对');
  return value;
}

/// Where a chat's folder that still holds files goes when its conversation moves into a project.
export const MOVED_CHATS = 'OrZen Chats';

/// Whether a file is anywhere in the folder; empty folders in it, such as the `outputs` a chat
/// starts with, and Finder's `.DS_Store` do not count.
export async function holdsFiles(folder: string): Promise<boolean> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (entry.isDirectory() ? await holdsFiles(join(folder, entry.name)) : entry.name !== '.DS_Store') return true;
  }
  return false;
}

/// `name` in `parent`, or with a number after it when that is taken.
export async function freePath(parent: string, name: string): Promise<string> {
  let target = join(parent, name);
  for (let copy = 2; await stat(target).then(() => true, () => false); copy += 1) target = join(parent, `${name} ${copy}`);
  return target;
}

/// Whether `path` is `root` or anywhere in it. A root that ends in a separator, as `/` does,
/// takes no second one.
export function within(root: string, path: string): boolean {
  const base = resolve(root);
  const target = resolve(path);
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

/// Whether `path` is in `root`, not `root` itself.
export function inside(root: string, path: string): boolean {
  return within(root, path) && resolve(path) !== resolve(root);
}

/// Where a file an answer or a client names lies, for a conversation in `cwd`: a full path as it
/// is; a relative one in the folder, or, in a chat, in its `outputs/` when it is not in the folder,
/// as an agent that worked in there writes it (inside `outputs/` only). The path in the folder
/// when it is in neither, for whoever reads it to fail on.
export async function conversationFile(cwd: string, kind: ConversationKind, path: string): Promise<string> {
  if (isAbsolute(path)) return path;
  const direct = join(cwd, path);
  if (kind !== 'chat' || await isFile(direct)) return direct;
  const outputs = join(cwd, 'outputs');
  const there = join(outputs, path);
  return inside(outputs, there) && await isFile(there) ? there : direct;
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then(info => info.isFile(), () => false);
}

/// A folder's name in ~/Documents, `~/…`, or a full path, as the machine with `home` reads it; null
/// for anything else.
export function folderPath(home: string, folder: string): string | null {
  if (folder.startsWith('~/')) return resolve(home, folder.slice(2));
  if (isAbsolute(folder)) return resolve(folder);
  if (!folder || /[/\\\0]/.test(folder) || folder.startsWith('.')) return null;
  return join(home, 'Documents', folder);
}

/// The chats' own folder, or one in it: no place for a project.
export function inChats(chatRoot: string, path: string): boolean {
  return resolve(path) === resolve(chatRoot) || inside(chatRoot, path);
}
