import { execFile } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

const git = promisify(execFile);

/// Worktrees the agents' apps keep inside the repository: Claude's (`.claude/worktrees/<name>`)
/// and OrZen's own (`.orzen/worktrees/<name>`).
const KEPT_INSIDE = /^(.+?)\/\.(?:claude|orzen)\/worktrees\/[^/]+(?:\/|$)/;

/// The repository whose git worktree `cwd` is in: the folder of its main worktree, where its
/// project is. Null in the repository's own folder, outside git, and for a bare repository. A
/// worktree already removed is known by where the agents keep theirs.
export async function worktreeRepository(cwd: string): Promise<string | null> {
  const dirs = await git('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { timeout: 5_000 })
    .then(({ stdout }) => stdout.trim().split('\n'), () => null);
  const [own, common] = dirs ?? [];
  if (own && common) {
    if (resolve(own) === resolve(common)) return null;
    return basename(common) === '.git' ? dirname(resolve(common)) : null;
  }
  return KEPT_INSIDE.exec(resolve(cwd))?.[1] ?? null;
}
