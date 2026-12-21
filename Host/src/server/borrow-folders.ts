import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync, type Dirent } from 'node:fs';
import { join, sep } from 'node:path';
import type { AgentDriver } from '../contracts/agents.ts';
import { REMOTE_WORKSPACES } from '../contracts/remote-channel.ts';

const ORIGIN = '.orzen-origin';
/// Before a machine's id, which no machine name as a folder (`folderName`) starts with.
const OWN = '@';
const LISTED = 100_000;

export interface Borrower {
  id: string;
  name: string;
}

/// Where sessions run here for another machine: a folder for each folder of that machine's, under a
/// root of its own named by its id. Roots were named by the machine's name before, which two
/// machines may share and a rename leaves behind, so whose a session in one is cannot be told:
/// those roots are only for going on with a session a conversation names by its id, which runs
/// where it is. Nothing in them is listed, deleted or moved.
export class BorrowFolders {
  #base: string;

  constructor(dataDirectory: string) {
    this.#base = join(dataDirectory, REMOTE_WORKSPACES);
  }

  /// The folder of that machine's own root for its folder, made if need be.
  folder(machine: Borrower, cwd: string): string {
    const folder = join(this.ownRoot(machine), digest(cwd));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, ORIGIN), cwd);
    return realpathSync(folder);
  }

  /// That machine's own root, made if need be.
  ownRoot(machine: Borrower): string {
    const root = this.#own(machine);
    mkdirSync(root, { recursive: true });
    return root;
  }

  /// The folder a session that goes on runs in, as Claude Code keeps its records by folder: the one
  /// for its folder it is in, its own root's first, then those of the roots by name; its own root's
  /// when it is in none.
  async resumed(machine: Borrower, cwd: string, driver: AgentDriver, nativeId: string): Promise<string> {
    const named = this.#named().map(root => join(root, digest(cwd))).filter(existsSync).map(folder => realpathSync(folder));
    if (!named.length) return this.folder(machine, cwd);
    const own = this.existing(machine, cwd);
    for (const folder of [...own ? [own] : [], ...named]) if (await hasSession(driver, folder, nativeId)) return folder;
    return this.folder(machine, cwd);
  }

  /// The existing folder for that machine's folder in its own root.
  existing(machine: Borrower, cwd: string): string | null {
    const folder = join(this.#own(machine), digest(cwd));
    return existsSync(folder) ? realpathSync(folder) : null;
  }

  /// Where Claude Code here kept the memory of that machine's folder, before it moved to that
  /// machine: its own root's folder, or that of the root of its name sessions ran in before.
  remembered(machine: Borrower, cwd: string): string | null {
    const named = join(this.#base, folderName(machine.name), digest(cwd));
    return this.existing(machine, cwd) ?? (existsSync(named) ? realpathSync(named) : null);
  }

  /// The folders of that machine's own root, those for its folder with `cwd`.
  workspaces(machine: Borrower, cwd?: string): string[] {
    if (!cwd) return foldersIn(this.#own(machine));
    const folder = this.existing(machine, cwd);
    return folder ? [folder] : [];
  }

  /// The folder of that machine's own root a session is in, null when it is in none. It throws when
  /// it is in more than one, as which one is meant cannot be told.
  async find(machine: Borrower, driver: AgentDriver, nativeId: string): Promise<string | null> {
    const folders = foldersIn(this.#own(machine));
    const found = (await Promise.all(folders.map(async folder => await hasSession(driver, folder, nativeId) ? folder : null))).filter(folder => folder !== null);
    if (found.length > 1) throw new Error('这个会话在这台主机上有不止一份，分不清是哪一份');
    return found[0] ?? null;
  }

  /// The folder of a root by name a session is in, null when none: kept there, not deleted or moved.
  async named(driver: AgentDriver, nativeId: string): Promise<string | null> {
    const folders = this.#named().flatMap(foldersIn);
    const found = await Promise.all(folders.map(folder => hasSession(driver, folder, nativeId)));
    return folders.find((_folder, index) => found[index]) ?? null;
  }

  /// The folder of that machine's a folder here stands for.
  origin(machine: Borrower, folder: string): string {
    if (!folder.includes(`${sep}${REMOTE_WORKSPACES}${sep}`)) return folder;
    try {
      return readFileSync(join(folder, ORIGIN), 'utf8');
    } catch {
      return this.ownRoot(machine);
    }
  }

  #own(machine: Borrower): string {
    return join(this.#base, `${OWN}${folderName(machine.id)}`);
  }

  /// The roots by a machine's name, kept from before roots were by id.
  #named(): string[] {
    return entriesOf(this.#base).filter(entry => entry.isDirectory() && !entry.name.startsWith(OWN)).map(entry => join(this.#base, entry.name));
  }
}

/// A machine's name as a folder: as it is when it is one already, as the folders kept so far are;
/// otherwise what it loses is made good by a digest of the whole name. Only the characters lost
/// replaced, two Chinese names of the same length were one folder, and their sessions mixed.
export function folderName(name: string): string {
  const safe = name.replace(/[^\w.-]/g, '_');
  if (safe === name && !/^\.*$/.test(name)) return name;
  return `${safe}-${createHash('sha256').update(name).digest('hex').slice(0, 8)}`;
}

function digest(cwd: string): string {
  return createHash('sha256').update(cwd).digest('hex').slice(0, 24);
}

async function hasSession(driver: AgentDriver, folder: string, nativeId: string): Promise<boolean> {
  if (!driver.listSessions) throw new Error(`${driver.name} 列不出会话`);
  const lists = await Promise.all([false, true].map(archived => driver.listSessions!({ cwd: folder, limit: LISTED, archived })));
  return lists.flat().some(entry => entry.nativeId === nativeId);
}

/// A folder's entries; none when it is not there, an error when it cannot be read.
function entriesOf(folder: string): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function foldersIn(root: string): string[] {
  return entriesOf(root).filter(entry => entry.isDirectory() && !entry.name.startsWith('pictures-')).map(entry => realpathSync(join(root, entry.name)));
}
