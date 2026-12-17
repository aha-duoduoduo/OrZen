import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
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

export async function ucuProgram(home: string, search: UcuSearch = {}): Promise<string | null> {
  const link = join(home, '.local', 'bin', 'ucu');
  if (await executable(link)) return link;
  const app = await macApp('UCU.app', UCU_APP_ID, home, search);
  const program = app && join(app, 'Contents', 'MacOS', 'ucu');
  return program && await executable(program) ? program : null;
}

function executable(path: string): Promise<boolean> {
  return access(path, constants.X_OK).then(() => true, () => false);
}
