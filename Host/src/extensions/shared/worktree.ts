import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { HostError } from '../../contracts/errors.ts';

const git = promisify(execFile);

/// A branch and folder of its own, for a delegated task or a conversation, in the repository of the
/// conversation it works for.
export interface Worktree {
  path: string;
  branch: string;
  repository: string;
}

/// A new worktree of the repository holding `cwd`, on a new branch from its current commit,
/// under `.orzen/worktrees`, which git is told to ignore.
export async function addWorktree(cwd: string): Promise<Worktree> {
  const root = (await git('git', ['-C', cwd, 'rev-parse', '--show-toplevel']).catch(() => {
    throw new HostError('unsupported', 'worktree 只能用于 git 仓库中的对话');
  })).stdout.trim();
  const name = randomUUID().slice(0, 8);
  const path = join(root, '.orzen', 'worktrees', name);
  const branch = `orzen/${name}`;
  await mkdir(join(root, '.orzen', 'worktrees'), { recursive: true });
  const common = resolve(root, (await git('git', ['-C', root, 'rev-parse', '--git-common-dir'])).stdout.trim());
  const exclude = join(common, 'info', 'exclude');
  if (!(await readFile(exclude, 'utf8').catch(() => '')).split('\n').includes('.orzen/')) {
    await mkdir(join(common, 'info'), { recursive: true });
    await appendFile(exclude, '\n.orzen/\n');
  }
  await git('git', ['-C', root, 'worktree', 'add', '-b', branch, path, 'HEAD']);
  return { path, branch, repository: root };
}

/// Merges the branch into the one its repository has checked out, when that merges cleanly;
/// otherwise lists the conflicting files and changes nothing.
export async function mergeWorktree(worktree: Worktree): Promise<{ merged: boolean; conflicts: string[] }> {
  const check = await git('git', ['-C', worktree.repository, 'merge-tree', '--write-tree', '--name-only', 'HEAD', worktree.branch])
    .then(() => null, (error: { code?: number; stdout?: string }) => error);
  if (check) {
    if (check.code !== 1) throw new HostError('internal', '无法检查合并');
    const conflicts = String(check.stdout ?? '').split('\n').slice(1).filter(line => line && !line.startsWith('Auto-merging') && !line.startsWith('CONFLICT'));
    return { merged: false, conflicts };
  }
  await git('git', ['-C', worktree.repository, 'merge', '--no-ff', '--no-edit', worktree.branch]).catch((error: Error) => {
    throw new HostError('busy', `合并失败：${error.message.split('\n').find(Boolean) ?? ''}`);
  });
  return { merged: true, conflicts: [] };
}

/// Removes the folder; the branch stays. Without `force`, git refuses one with changes, or locked.
export async function removeWorktree(worktree: Worktree, options: { force: boolean }): Promise<void> {
  await git('git', ['-C', worktree.repository, 'worktree', 'remove', ...(options.force ? ['--force'] : []), worktree.path]);
}

/// Whether the branch is merged into the one its repository has checked out.
export async function isMerged(worktree: Pick<Worktree, 'repository' | 'branch'>): Promise<boolean> {
  return git('git', ['-C', worktree.repository, 'merge-base', '--is-ancestor', worktree.branch, 'HEAD']).then(() => true, () => false);
}

/// Deletes the branch; without `force`, only once it is merged.
export async function deleteBranch(worktree: Pick<Worktree, 'repository' | 'branch'>, options: { force: boolean }): Promise<void> {
  await git('git', ['-C', worktree.repository, 'branch', options.force ? '-D' : '-d', worktree.branch]);
}

/// Whether the branch is still there.
export async function hasBranch(worktree: Pick<Worktree, 'repository' | 'branch'>): Promise<boolean> {
  return git('git', ['-C', worktree.repository, 'rev-parse', '--verify', '--quiet', `refs/heads/${worktree.branch}`]).then(() => true, () => false);
}

/// Whether the folder has nothing uncommitted, untracked files included. The first line of
/// `git status` answers it, so a long one is not read to the end; a status that cannot be read
/// is an error, not clean.
export function isClean(path: string): Promise<boolean> {
  return new Promise((done, fail) => {
    const child = spawn('git', ['-C', path, 'status', '--porcelain'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let changed = false;
    let said = '';
    child.stdout.on('data', () => {
      changed = true;
      child.kill();
    });
    child.stderr.on('data', (chunk: Buffer) => { said += chunk.toString(); });
    child.on('error', fail);
    child.on('close', code => {
      if (changed) return done(false);
      if (code === 0) return done(true);
      fail(new Error(said.trim() || `git status 失败（${code}）`));
    });
  });
}
