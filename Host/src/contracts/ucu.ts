// Where the `ucu` program is: the link UCU's installer from source puts in ~/.local/bin, else the
// program inside UCU.app, which the downloaded app has and links nowhere. The app is found by its id,
// in the usual folders and then by Spotlight. What registers it with agents still names it `ucu`.
import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { identity } from '../identity.ts';

export const UCU_APP_ID = 'com.infinite-explorations.UCU';

/// Whether an extension runs in the machine's own Host, the one in its usual folder, which alone
/// works with the user's UCU: a Host started for a test, in a folder of its own, answered real
/// system dialogs on 2026-11-29.
export function inMachineHost(paths: { home: string; data: string }, extension: string): boolean {
  return process.platform === 'darwin' && paths.data === join(paths.home, 'Library', 'Application Support', identity.hostFolder, 'extension-data', extension);
}

export interface UcuSearch {
  /// Folders an UCU.app may be in; by default /Applications and ~/Applications.
  folders?: string[];
  /// Whether to ask Spotlight for the app when it is in none of them.
  spotlight?: boolean;
}

/// The program's path; null without UCU.
export function ucuProgram(home: string, search: UcuSearch = {}): string | null {
  const link = join(home, '.local', 'bin', 'ucu');
  if (executable(link)) return link;
  if (process.platform !== 'darwin' && !search.folders) return null;
  const folders = search.folders ?? ['/Applications', join(home, 'Applications')];
  const apps = folders.map(folder => join(folder, 'UCU.app'));
  for (const app of [...apps, ...(search.spotlight ?? true ? spotlight() : [])]) {
    const program = join(app, 'Contents', 'MacOS', 'ucu');
    if (executable(program) && appId(app) === UCU_APP_ID) return program;
  }
  return null;
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function appId(app: string): string | null {
  try {
    return execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(app, 'Contents', 'Info.plist')],
      { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function spotlight(): string[] {
  if (process.platform !== 'darwin') return [];
  try {
    return execFileSync('/usr/bin/mdfind', [`kMDItemCFBundleIdentifier == '${UCU_APP_ID}'`],
      { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean);
  } catch {
    return [];
  }
}
