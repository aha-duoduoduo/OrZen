// Finding a Mac app by its bundle id: in the usual folders, then by Spotlight.
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export interface AppSearch {
  /// Folders the app may be in; by default /Applications and ~/Applications.
  folders?: string[];
  /// Whether to ask Spotlight for the app when it is in none of them, or a stand-in for tests.
  spotlight?: boolean | ((id: string) => Promise<string[]>);
}

/// `ORZEN_APP_FOLDERS` (folders joined by `:`): the only places apps are looked for, without
/// Spotlight, so a test Host sees the apps it was given and not this Mac's.
export function appSearch(environment: NodeJS.ProcessEnv = process.env): AppSearch {
  const folders = environment.ORZEN_APP_FOLDERS?.split(':').filter(Boolean);
  return folders?.length ? { folders, spotlight: false } : {};
}

/// The app's path, one of `files` (such as `UCU.app`) in a folder of `search` or wherever
/// Spotlight knows it, when its bundle id is `id`; null when there is none, and always off a Mac
/// unless folders are given. Spotlight is asked only when none of the folders holds it.
export async function macApp(files: string | string[], id: string, home: string, search: AppSearch = {}): Promise<string | null> {
  if (process.platform !== 'darwin' && !search.folders) return null;
  const names = Array.isArray(files) ? files : [files];
  const folders = search.folders ?? ['/Applications', join(home, 'Applications')];
  for (const folder of folders) {
    for (const file of names) {
      const app = join(folder, file);
      if (await appId(app) === id) return app;
    }
  }
  if (search.spotlight === false) return null;
  const found = typeof search.spotlight === 'function' ? await search.spotlight(id) : await spotlight(id);
  for (const app of found) {
    if (await appId(app) === id) return app;
  }
  return null;
}

async function appId(app: string): Promise<string | null> {
  const plist = join(app, 'Contents', 'Info.plist');
  if (!await access(plist).then(() => true, () => false)) return null;
  try {
    const { stdout } = await exec('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist], { encoding: 'utf8', timeout: 3_000 });
    return stdout.trim();
  } catch {
    return null;
  }
}

async function spotlight(id: string): Promise<string[]> {
  if (process.platform !== 'darwin') return [];
  try {
    const { stdout } = await exec('/usr/bin/mdfind', [`kMDItemCFBundleIdentifier == '${id}'`], { encoding: 'utf8', timeout: 3_000 });
    return stdout.split('\n').filter(Boolean);
  } catch {
    return [];
  }
}
