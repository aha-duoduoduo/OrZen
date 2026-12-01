import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MemoryFile } from '../../contracts/remote-channel.ts';

// Claude Code's memory of a project another machine owns is kept on that machine, beside the
// other agents'. Before 2026-11-29 the machine running Claude Code
// for it kept one of its own, in the folder kept here for that machine's folder: this hands it
// over once; `server/remote-memory.ts` reads it there.

const INDEX = 'MEMORY.md';

/// Adds `files` to the memory in `folder`: a file it has not is written, one it has the same is
/// left, one that differs is kept under another name; the index gets the lines it lacks, linking
/// the names the files were kept under.
export async function mergeMemory(folder: string, files: MemoryFile[]): Promise<void> {
  await mkdir(folder, { recursive: true });
  const renamed = new Map<string, string>();
  for (const file of files.filter(entry => entry.name !== INDEX && !entry.name.includes('/'))) {
    for (let name = file.name, next = 2; ; name = file.name.replace(/\.md$/, `-${next++}.md`)) {
      const there = await readFile(join(folder, name), 'utf8').catch(() => null);
      if (there === null) await writeFile(join(folder, name), file.text);
      if (there !== null && there !== file.text) continue;
      if (name !== file.name) renamed.set(file.name, name);
      break;
    }
  }
  const index = files.find(entry => entry.name === INDEX);
  if (!index) return;
  const kept = await readFile(join(folder, INDEX), 'utf8').catch(() => '');
  const have = new Set(kept.split('\n').map(line => line.trim()).filter(Boolean));
  const added = index.text.split('\n')
    .map(line => [...renamed].reduce((text, [from, to]) => text.replaceAll(`](${from})`, `](${to})`), line))
    .filter(line => line.trim() && !have.has(line.trim()));
  if (added.length) await writeFile(join(folder, INDEX), `${kept}${kept && !kept.endsWith('\n') ? '\n' : ''}${added.join('\n')}\n`);
}
