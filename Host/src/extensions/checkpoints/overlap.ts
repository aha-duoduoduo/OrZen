import type { HostApi } from '../../contracts/extensions.ts';
import type { Conversation } from '../../contracts/records.ts';

// Who else changes files in the working directory a turn starts in, told to its agent so two
// conversations do not edit the same files in the same folder.

/// How many of an idle conversation's last turns count for files it left uncommitted, and how
/// long after its last activity.
const RECENT_TURNS = 3;
const LEFT_WINDOW_MS = 3 * 24 * 3_600_000;
const FILES_SHOWN = 12;

export interface OverlapReader {
  host: HostApi;
  /// The top of the working tree a conversation works in; null for none.
  topOf(conversation: Conversation): Promise<string | null>;
  /// The snapshot its running turn began with.
  turnBegan(conversation: Conversation): string | null;
  /// The paths that differ between two snapshots; `HEAD` is the commit checked out.
  differ(from: string, to: string): Promise<string[]>;
}

/// Ahead of a turn whose working tree at `top` is now the snapshot `now`: the other conversations,
/// not of its own family, that are running there, with what changed since their turn began, and
/// those that left files uncommitted there; null when there are none.
export async function overlapNote(reader: OverlapReader, conversation: Conversation, top: string, now: string): Promise<string | null> {
  const { host } = reader;
  const family = familyOf(host, conversation);
  const since = Date.now() - LEFT_WINDOW_MS;
  const candidates = host.read.conversations().filter(other =>
    !family.has(other.id) && !other.deletedAt && (other.status !== 'idle' || Date.parse(other.activityAt) > since));
  const here = (await Promise.all(candidates.map(async other => ((await reader.topOf(other)) === top ? other : null))))
    .filter((other): other is Conversation => Boolean(other));
  if (!here.length) return null;
  let dirty: Set<string> | null = null;
  const lines: string[] = [];
  for (const other of here) {
    const name = `"${other.title}" (${other.id}, ${other.agent})`;
    if (other.status !== 'idle') {
      const began = reader.turnBegan(other);
      const files = began ? await reader.differ(began, now).catch(() => []) : [];
      lines.push(`- ${name} is running now; ${files.length ? `since its turn began, these files changed here: ${list(files)}` : 'nothing has changed here since its turn began'}.`);
      continue;
    }
    dirty ??= new Set(await reader.differ('HEAD', now).catch(() => []));
    if (!dirty.size) continue;
    const left = recentFiles(host, other).filter(path => dirty!.has(path));
    if (left.length) lines.push(`- ${name} left these files uncommitted: ${list(left)}.`);
  }
  if (!lines.length) return null;
  return [
    `Other conversations work in this working directory (${top}):`,
    ...lines,
    'Before changing files, work in a branch and worktree of your own, not in this folder; when your work is verified, merge it into the main line and remove the worktree and branch. Do not commit, revert, stash or reformat files the others changed.'
  ].join('\n');
}

/// The conversation, those above it and those under them: they work together by design.
export function familyOf(host: HostApi, conversation: Conversation): Set<string> {
  let root = conversation;
  for (let parent = root.parentId ? host.read.conversation(root.parentId) : null; parent; parent = parent.parentId ? host.read.conversation(parent.parentId) : null) root = parent;
  const family = new Set<string>();
  const add = (id: string) => {
    family.add(id);
    for (const child of host.read.children(id)) add(child.id);
  };
  add(root.id);
  return family;
}

function recentFiles(host: HostApi, conversation: Conversation): string[] {
  const turns = host.read.conversationTurns(conversation.id).filter(turn => !turn.reverted).slice(-RECENT_TURNS);
  return [...new Set(turns.flatMap(turn => host.read.turnItems(turn.id, 'x.checkpoints.turn').flatMap(item =>
    Array.isArray(item.data.files) ? (item.data.files as { path?: unknown }[]).map(file => String(file.path ?? '')).filter(Boolean) : [])))];
}

function list(paths: string[]): string {
  return `${paths.slice(0, FILES_SHOWN).join(', ')}${paths.length > FILES_SHOWN ? ` and ${paths.length - FILES_SHOWN} more` : ''}`;
}
