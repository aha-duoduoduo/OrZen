// Where the `ucu` program is: the link UCU's installer from source puts in ~/.local/bin, else the
// program inside UCU.app, which the downloaded app has and links nowhere. The app is found by its id,
// in the usual folders and then by Spotlight. What registers it with agents still names it `ucu`.
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { identity } from '../identity.ts';
import { type AppSearch, macApp } from './mac-apps.ts';

export const UCU_APP_ID = 'com.infinite-explorations.UCU';

/// Whether an extension runs in the machine's own Host, the one in its usual folder, which alone
/// works with the user's UCU: a Host started for a test, in a folder of its own, answered real
/// system dialogs on 2026-11-29.
export function inMachineHost(paths: { home: string; data: string }, extension: string): boolean {
  return process.platform === 'darwin' && paths.data === join(paths.home, 'Library', 'Application Support', identity.hostFolder, 'extension-data', extension);
}

export type UcuSearch = AppSearch;

/// The program's path; null without UCU.
export function ucuProgram(home: string, search: UcuSearch = {}): string | null {
  const link = join(home, '.local', 'bin', 'ucu');
  if (executable(link)) return link;
  const app = macApp('UCU.app', UCU_APP_ID, home, search);
  const program = app && join(app, 'Contents', 'MacOS', 'ucu');
  return program && executable(program) ? program : null;
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
