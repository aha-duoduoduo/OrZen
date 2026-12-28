import { realpath } from 'node:fs/promises';
import { basename, dirname, sep } from 'node:path';
import { REMOTE_WORKSPACES } from '../contracts/remote-channel.ts';

/// A session's record as an agent keeps it, in a folder named after the session's.
export interface SessionCopy {
  path: string;
  cwd: string | null;
}

/// The copy of a session of the folder it was in (`cwd`, as its header says), or its only one. One
/// kept for another machine (`lentFolder`) is taken only when its folder is named, and never stands
/// in for one of this machine's own. It throws when there are several and none of that folder, as
/// which one is meant cannot be told.
export async function copyOf<T extends SessionCopy>(agent: string, copies: T[], cwd?: string): Promise<T | null> {
  const real = cwd ? await realpath(cwd).catch(() => cwd) : null;
  const of = (copy: T) => copy.cwd !== null && (copy.cwd === cwd || copy.cwd === real);
  if (real && lentFolder(real)) return copies.find(of) ?? null;
  const own = copies.filter(copy => !isLent(copy));
  const there = own.filter(of);
  if (there.length === 1) return there[0]!;
  if (own.length > 1) throw new Error(`这个 ${agent} 会话有不止一份，分不清是哪一份`);
  return own[0] ?? null;
}

/// Whether it is of a session run here for another machine.
export function isLent(copy: SessionCopy): boolean {
  return lentFolder(copy.cwd ?? basename(dirname(copy.path)));
}

/// A folder a session runs in for another machine; Pi and DeepSeek Harness name a session's folder
/// after its path.
function lentFolder(folder: string): boolean {
  return folder.includes(`${sep}${REMOTE_WORKSPACES}${sep}`) || folder.includes(`-${REMOTE_WORKSPACES}-`);
}
