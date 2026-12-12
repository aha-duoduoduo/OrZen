import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The Host's version: its package's, and the commit it was built from. Node's own modules only:
// the staging script reads commits with it too.

/// This copy of the Host: the repository's `Host/`, or `<root>/versions/<version>` under the launcher.
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/// A commit, “+” after it when the folder had changes, and the commit's date.
export interface Commit {
  commit: string;
  date: string;
}

let build: string | null | undefined;

/// The package's version, as agents are told it.
export function packageVersion(): string {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  return manifest.version;
}

/// The package's version and the commit it was built from, “2.0.0-dev (b022be5, 2026-10-23)”, so
/// machines on different builds tell apart (clients, turn records).
export function hostVersion(): string {
  if (build === undefined) build = described(sourceCommit(ROOT));
  return build ? `${packageVersion()} (${build})` : packageVersion();
}

/// The version an installed runtime folder is, as `hostVersion` says it: the Host's after it took
/// on that version's extensions.
export function runtimeVersion(directory: string): string {
  const recorded = described(recordedCommit(directory));
  return recorded ? `${packageVersion()} (${recorded})` : packageVersion();
}

/// The commit a Host folder was built from: the one written down when it was staged or fetched
/// (`build.json`), else the one its checkout is at, as on a server that pulls.
export function sourceCommit(folder: string): Commit | null {
  return recordedCommit(folder) ?? checkoutCommit(folder);
}

/// The one written down; null for a checkout.
export function recordedCommit(folder: string): Commit | null {
  try {
    const recorded = JSON.parse(readFileSync(join(folder, 'build.json'), 'utf8')) as Partial<Commit>;
    return recorded.commit ? { commit: recorded.commit, date: recorded.date ?? '' } : null;
  } catch {
    // Not staged.
    return null;
  }
}

function checkoutCommit(folder: string): Commit | null {
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', folder, ...args], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const [commit, date] = git('log', '-1', '--format=%h %cs').split(' ');
    const changed = git('status', '--porcelain', '--', '.') ? '+' : '';
    return commit ? { commit: `${commit}${changed}`, date: date ?? '' } : null;
  } catch {
    return null;
  }
}

function described(found: Commit | null): string | null {
  return found ? [found.commit, found.date].filter(Boolean).join(', ') : null;
}
