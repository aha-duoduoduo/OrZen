import { execFile } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

const git = promisify(execFile);

const KEPT_INSIDE = /^(.+?)\/\.(?:claude|orzen)\/worktrees\/[^/]+(?:\/|$)/;

export function worktreeRepository(cwd: string): Promise<string | null> {
  const known = recent.get(cwd);
  if (known && Date.now() - known.at < REMEMBERED_MS) return known.found;
  const found = lookUp(cwd);
  recent.set(cwd, { at: Date.now(), found });
  if (recent.size > 1_000) recent.delete(recent.keys().next().value!);
  return found;
}

const REMEMBERED_MS = 10_000;
const recent = new Map<string, { at: number; found: Promise<string | null> }>();

async function lookUp(cwd: string): Promise<string | null> {
  const dirs = await git('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { timeout: 5_000 })
    .then(({ stdout }) => stdout.trim().split('\n'), () => null);
  const [own, common] = dirs ?? [];
  if (own && common) {
    if (resolve(own) === resolve(common)) return null;
    return basename(common) === '.git' ? dirname(resolve(common)) : null;
  }
  return KEPT_INSIDE.exec(resolve(cwd))?.[1] ?? null;
}
