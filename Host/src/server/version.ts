import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

export interface Commit {
  commit: string;
  date: string;
}

let build: string | null | undefined;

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

export function runtimeVersion(directory: string): string {
  const recorded = described(recordedCommit(directory));
  return recorded ? `${packageVersion()} (${recorded})` : packageVersion();
}

export function sourceCommit(folder: string): Commit | null {
  return recordedCommit(folder) ?? checkoutCommit(folder);
}

export function recordedCommit(folder: string): Commit | null {
  try {
    const recorded = JSON.parse(readFileSync(join(folder, 'build.json'), 'utf8')) as Partial<Commit>;
    return recorded.commit ? { commit: recorded.commit, date: recorded.date ?? '' } : null;
  } catch {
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
