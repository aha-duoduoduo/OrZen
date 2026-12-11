import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import type { HostApi } from '../../contracts/extensions.ts';
import { errorText } from '../../contracts/errors.ts';
import { pulled, readPiece } from '../shared/pieces.ts';

// Files a conversation sends with a message or an answer, by their paths on its machine: kept in
// the attachment store of the machine the other conversation is on before the message goes, so
// it reads them as any attachment. One that cannot be read, or does not come over whole, stops
// the message, and the sender is told why.

/// What the attachment store takes (`MAX_ATTACHMENT_BYTES`).
const MAX_BYTES = 1024 * 1024 * 1024;

export interface File { path: string; name: string; size: number }

/// A file offered to another machine: what it fetches by its place in the list, and checks.
export interface OfferedFile { name: string; size: number; sha256: string }

/// The files an agent named, relative ones from its conversation's folder: each a file it can read,
/// within the store's limit.
export async function named(cwd: string, value: unknown): Promise<File[]> {
  if (value === undefined || value === null || value === '') return [];
  const paths = Array.isArray(value) ? value : [value];
  const files: File[] = [];
  for (const entry of paths) {
    if (typeof entry !== 'string' || !entry.trim()) throw new Error('`files` takes the paths of files on this machine.');
    const path = isAbsolute(entry.trim()) ? entry.trim() : resolve(cwd, entry.trim());
    const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
      throw new Error(`Could not read ${path}: ${error.code ?? error.message}. Nothing was sent.`);
    });
    if (!info.isFile()) throw new Error(`${path} is not a file. Nothing was sent.`);
    if (info.size > MAX_BYTES) throw new Error(`${path} is over 1 GB, more than an attachment can be. Nothing was sent.`);
    files.push({ path, name: basename(path), size: info.size });
  }
  return files;
}

/// Copies the files into this machine's attachment store, for a message here; none stays when one
/// cannot be copied.
export async function keepHere(host: HostApi, files: File[]): Promise<string[]> {
  return keepAll(host, files.map(file => () => host.saveAttachment({ name: file.name, body: createReadStream(file.path), size: file.size })));
}

/// Fetches the files another machine offers, a piece at a time, each kept only when its size and
/// content are what that machine said; none stays when one does not come whole.
export async function fetchFiles(host: HostApi, machine: string, key: string, files: OfferedFile[]): Promise<string[]> {
  return keepAll(host, files.map((file, index) => () => host.saveAttachment({
    name: file.name, size: file.size, sha256: file.sha256,
    body: pulled(offset => host.machines.call<{ data: string; done: boolean }>(machine, 'piece', { key, index, offset }))
  }).catch((error: unknown) => {
    throw new Error(`${file.name} did not come over whole: ${errorText(error)}`);
  })));
}

async function keepAll(host: HostApi, saves: (() => Promise<{ id: string }>)[]): Promise<string[]> {
  const kept: string[] = [];
  try {
    for (const save of saves) kept.push((await save()).id);
    return kept;
  } catch (error) {
    await discard(host, kept);
    throw error;
  }
}

export async function discard(host: HostApi, ids: string[]): Promise<void> {
  for (const id of ids) await host.discardAttachment(id).catch(() => undefined);
}

/// Files this machine offers others while they fetch them, by the key of the message or answer.
export class Offers {
  #offered = new Map<string, string[]>();

  /// Offers the files under a new key, with what the other machine checks them against.
  async offer(files: File[]): Promise<{ key: string; files: OfferedFile[] }> {
    const key = randomUUID();
    const offered = await Promise.all(files.map(async file => ({ name: file.name, size: file.size, sha256: await sha256(file.path) })));
    this.#offered.set(key, files.map(file => file.path));
    return { key, files: offered };
  }

  withdraw(key: string): void {
    this.#offered.delete(key);
  }

  piece(params: Record<string, unknown>): Promise<{ data: string; done: boolean }> {
    const path = this.#offered.get(String(params.key))?.[Number(params.index)];
    if (!path) throw new Error('没有这个文件');
    return readPiece(path, Number(params.offset) || 0);
  }
}

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/// The other machine's Host is older than files between conversations.
export function olderHost(error: unknown, method: string): boolean {
  return errorText(error).includes(`relay.${method}`);
}
