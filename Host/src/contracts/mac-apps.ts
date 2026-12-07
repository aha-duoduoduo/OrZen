// Finding a Mac app by its bundle id: in the usual folders, then by Spotlight.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export interface AppSearch {
  /// Folders the app may be in; by default /Applications and ~/Applications.
  folders?: string[];
  /// Whether to ask Spotlight for the app when it is in none of them.
  spotlight?: boolean;
}

/// `ORZEN_APP_FOLDERS` (folders joined by `:`): the only places apps are looked for, without
/// Spotlight, so a test Host sees the apps it was given and not this Mac's.
export function appSearch(environment: NodeJS.ProcessEnv = process.env): AppSearch {
  const folders = environment.ORZEN_APP_FOLDERS?.split(':').filter(Boolean);
  return folders?.length ? { folders, spotlight: false } : {};
}

/// The app's path, `file` (such as `UCU.app`) in a folder of `search` or wherever Spotlight knows
/// it, when its bundle id is `id`; null when there is none, and always off a Mac unless folders are given.
export function macApp(file: string, id: string, home: string, search: AppSearch = {}): string | null {
  if (process.platform !== 'darwin' && !search.folders) return null;
  const folders = search.folders ?? ['/Applications', join(home, 'Applications')];
  for (const app of [...folders.map(folder => join(folder, file)), ...(search.spotlight ?? true ? spotlight(id) : [])]) {
    if (appId(app) === id) return app;
  }
  return null;
}

function appId(app: string): string | null {
  try {
    return execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(app, 'Contents', 'Info.plist')],
      { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function spotlight(id: string): string[] {
  if (process.platform !== 'darwin') return [];
  try {
    return execFileSync('/usr/bin/mdfind', [`kMDItemCFBundleIdentifier == '${id}'`],
      { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean);
  } catch {
    return [];
  }
}
