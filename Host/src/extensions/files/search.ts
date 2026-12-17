import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

export interface FoundEntry {
  path: string;
  kind: 'file' | 'folder';
}

const MOST_ENTRIES = 50_000;
const KEPT_MS = 10_000;
const SKIPPED = new Set(['node_modules', 'build', 'dist', 'DerivedData', 'Pods', 'target', '__pycache__', 'venv']);

const kept = new Map<string, { at: number; entries: Promise<FoundEntry[]> }>();

export function projectEntries(base: string, now = Date.now()): Promise<FoundEntry[]> {
  const known = kept.get(base);
  if (known && now - known.at < KEPT_MS) return known.entries;
  const entries = gitFiles(base).catch(() => walk(base)).then(withFolders);
  // Lists past their time go as a new one comes, so those of every folder ever typed in do not stay.
  for (const [folder, entry] of kept) if (now - entry.at >= KEPT_MS) kept.delete(folder);
  kept.set(base, { at: now, entries });
  entries.catch(() => kept.delete(base));
  return entries;
}

export function rank(entries: FoundEntry[], query: string, limit: number): FoundEntry[] {
  const wanted = query.toLowerCase();
  if (!wanted) {
    return entries.filter(entry => !entry.path.includes('/'))
      .sort((a, b) => (a.kind === b.kind ? a.path.localeCompare(b.path) : a.kind === 'folder' ? -1 : 1))
      .slice(0, limit);
  }
  const scored: { entry: FoundEntry; score: number; depth: number }[] = [];
  for (const entry of entries) {
    const path = entry.path.toLowerCase();
    const name = path.slice(path.lastIndexOf('/') + 1);
    const score = name.startsWith(wanted) ? 0 : name.includes(wanted) ? 1 : path.includes(wanted) ? 2
      : inOrder(wanted, name) ? 3 : inOrder(wanted, path) ? 4 : -1;
    if (score >= 0) scored.push({ entry, score, depth: path.split('/').length });
  }
  return scored
    .sort((a, b) => a.score - b.score || a.depth - b.depth || a.entry.path.length - b.entry.path.length || a.entry.path.localeCompare(b.entry.path))
    .slice(0, limit)
    .map(found => found.entry);
}

function inOrder(letters: string, text: string): boolean {
  let at = 0;
  for (const letter of letters) {
    at = text.indexOf(letter, at);
    if (at < 0) return false;
    at += 1;
  }
  return true;
}

function gitFiles(base: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', base, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { maxBuffer: 64 * 1024 * 1024, timeout: 5000 }, (error, stdout) => {
        if (error) return reject(error);
        resolve([...new Set(stdout.split('\0').filter(Boolean))].slice(0, MOST_ENTRIES));
      });
  });
}

async function walk(base: string): Promise<string[]> {
  const found: string[] = [];
  const folders = [''];
  while (folders.length && found.length < MOST_ENTRIES) {
    const folder = folders.shift()!;
    const entries = await readdir(join(base, folder), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!SKIPPED.has(entry.name)) folders.push(path);
      } else if (entry.isFile()) {
        found.push(path);
      }
    }
  }
  return found;
}

function withFolders(files: string[]): FoundEntry[] {
  const folders = new Set<string>();
  for (const file of files) {
    for (let at = file.indexOf('/'); at >= 0; at = file.indexOf('/', at + 1)) folders.add(file.slice(0, at));
  }
  return [
    ...[...folders].map(path => ({ path, kind: 'folder' as const })),
    ...files.map(path => ({ path, kind: 'file' as const }))
  ];
}
