import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { MemoryFile } from '../contracts/remote-channel.ts';

// The memory Claude Code kept here for another machine's project, handed over to that machine
// (`agents/remote/memory.ts`).

/// Larger files are no memories: left where they are.
const MAX_FILE_BYTES = 256 * 1024;

/// The memory files in `folder`, its index among them; none when there is no such folder.
export async function memoryFiles(folder: string): Promise<MemoryFile[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  const files: MemoryFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const path = join(folder, entry.name);
    if ((await stat(path)).size > MAX_FILE_BYTES) continue;
    files.push({ name: entry.name, text: await readFile(path, 'utf8') });
  }
  return files;
}

/// Takes away the files handed over.
export async function forgetMemory(folder: string, names: string[]): Promise<void> {
  for (const name of names) {
    if (name.includes('/') || name.includes('\\') || !name.endsWith('.md')) continue;
    await rm(join(folder, name), { force: true });
  }
}

