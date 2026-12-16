import { mkdir, rmdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { errorText } from '../../contracts/errors.ts';
import type { HostApi } from '../../contracts/extensions.ts';
import type { MachineInfo } from '../../contracts/machines.ts';
import type { Conversation } from '../../contracts/records.ts';
import { folderPath, inChats } from '../shared/files.ts';
import { isMerged, type Worktree } from '../shared/worktree.ts';
import { olderHost } from './files.ts';
import { olderText } from './parties.ts';

// Where conversations are found: by id, by the name they have now or had, with their roles, and
// the list an agent reads to choose where to send.

/// How many of a project's conversations a query gives in detail; the others by name and id.
const DETAILED = 8;
/// A conversation of the caller's project unused for longer is listed by name and id only. On
/// 2026-12-13, 21 of this project's 43 had been used within three days.
const QUIET_MS = 3 * 24 * 60 * 60 * 1000;
/// Names kept for a conversation, newest last.
const FORMER_KEPT = 10;

/// What a conversation does in its project: its role, a few words that are also its name, and
/// what that covers.
export interface Standing {
  role: string;
  duty?: string;
  /// It coordinates the project's conversations: one in a project.
  coordinator?: boolean;
}

/// What the extension keeps on a conversation: its standing, and the worktree it works in.
export interface Kept extends Partial<Standing> {
  worktree?: Worktree;
}

export function kept(conversation: Conversation): Kept {
  return (conversation.ext.relay as Kept | undefined) ?? {};
}

/// Changes what the extension keeps on a conversation; an undefined field goes.
export function keep(host: HostApi, conversationId: string, change: Partial<Record<keyof Kept, unknown>>): Conversation {
  const conversation = host.read.requireConversation(conversationId);
  const next: Record<string, unknown> = { ...kept(conversation), ...change };
  for (const key of Object.keys(next)) if (next[key] === undefined || next[key] === null || next[key] === '') delete next[key];
  return host.setConversationData(conversationId, Object.keys(next).length ? next : null);
}

export function standing(conversation: Conversation): Standing | null {
  const value = kept(conversation);
  if (typeof value.role !== 'string' || !value.role) return null;
  return { role: value.role, ...(value.duty ? { duty: value.duty } : {}), ...(value.coordinator ? { coordinator: true } : {}) };
}

/// A project's conversations with its coordinator first, the others as they were.
export function coordinatorFirst(conversations: Conversation[]): Conversation[] {
  return [...conversations].sort((one, other) => Number(Boolean(standing(other)?.coordinator)) - Number(Boolean(standing(one)?.coordinator)));
}

/// The names conversations had before, as people and models rename them. A name cut from the
/// first message is not one anyone called it by, so it is not kept.
export class Names {
  #host: HostApi;
  #known = new Map<string, { last: string; source: Conversation['titleSource']; former: string[] }>();

  constructor(host: HostApi) {
    this.#host = host;
  }

  observe(conversations: Conversation[]): void {
    for (const conversation of conversations) {
      if (conversation.parentId || conversation.deletedAt) continue;
      const known = this.#entry(conversation);
      if (known.last === conversation.title) continue;
      const former = known.source === 'auto' || !known.last ? known.former
        : [...known.former.filter(name => name !== known.last && name !== conversation.title), known.last].slice(-FORMER_KEPT);
      const next = { last: conversation.title, source: conversation.titleSource, former };
      this.#known.set(conversation.id, next);
      this.#host.state.set('names', next, conversation.id);
    }
  }

  former(conversation: Conversation): string[] {
    return this.#entry(conversation).former.filter(name => name !== conversation.title);
  }

  #entry(conversation: Conversation) {
    let entry = this.#known.get(conversation.id);
    if (!entry) {
      entry = this.#host.state.get<{ last: string; source: Conversation['titleSource']; former: string[] }>('names', conversation.id)
        ?? { last: conversation.title, source: conversation.titleSource, former: [] };
      this.#known.set(conversation.id, entry);
    }
    return entry;
  }
}

/// The owner under which the extension keeps a project's board and release.
export function project(cwd: string): string {
  return `project:${cwd}`;
}

/// The conversations a message can go to here: top ones, not deleted.
export function reachable(host: HostApi): Conversation[] {
  return host.read.conversations({ includeArchived: true }).filter(entry => !entry.parentId && !entry.deletedAt);
}

/// A conversation by its id or name, looked for in the project in `near` first (none: ''): the name it has now,
/// one it had, then a part of its name when only one has it. An archived one counts only when no
/// other does. With `exact`, only an id, the exact current name, or an exact former name is accepted. `missing`: none here has that id or name.
export function find(host: HostApi, names: Names, near: string, wanted: string, { exact = false }: { exact?: boolean } = {}): { conversation: Conversation; former: string | null } | { error: string; missing?: true } {
  if (!normalized(wanted)) return { error: 'Give the name or id of a conversation.' };
  const found = matches(host, names, near, wanted);
  if (!found) return { error: `No conversation is called "${wanted}". project_conversations lists them.`, missing: true };
  if (found.conversations.length > 1) {
    return { error: `More than one conversation is called "${wanted}": ${found.conversations.slice(0, 8).map(entry => described(entry)).join('; ')}. Give its id.` };
  }
  const only = found.conversations[0]!;
  if (exact && !found.exact) {
    return { error: `The only conversation like "${wanted}" is ${described(only)}. Give its id.` };
  }
  return { conversation: only, former: found.former ? wanted : null };
}

export function isExactMatch(entry: { id: string; title: string; former?: true }, wanted: string): boolean {
  return entry.id === wanted.trim() || normalized(entry.title) === normalized(wanted) || entry.former === true;
}

/// The conversations with that id, else the best tier of names that has any: those in `near`
/// when only one there has it. Null when none has it.
function matches(host: HostApi, names: Names, near: string, wanted: string): { conversations: Conversation[]; former: boolean; exact: boolean } | null {
  const all = reachable(host);
  const byId = all.find(entry => entry.id === wanted.trim());
  if (byId) return { conversations: [byId], former: false, exact: true };
  const name = normalized(wanted);
  if (!name) return null;
  const ordered = [...all.filter(entry => entry.cwd === near), ...all.filter(entry => entry.cwd !== near)];
  const tiers: [Conversation[], boolean, boolean][] = [
    [ordered.filter(entry => normalized(entry.title) === name), false, true],
    [ordered.filter(entry => names.former(entry).some(old => normalized(old) === name)), true, true],
    [ordered.filter(entry => normalized(entry.title).includes(name)), false, false]
  ];
  for (const [found, byFormer, exact] of tiers) {
    const live = found.filter(entry => !entry.archivedAt);
    const choice = live.length ? live : found;
    if (!choice.length) continue;
    const here = choice.filter(entry => entry.cwd === near);
    return { conversations: here.length === 1 ? here : choice, former: byFormer, exact };
  }
  return null;
}

/// What another machine is told of the conversations here with that id or name, and who actually
/// receives a message for each when the project has a coordinator.
export type Found = { id: string; title: string; agent: string; cwd: string; receiverId?: string; former?: true }[];

export function lookup(host: HostApi, names: Names, wanted: string, coordinatorOf?: (cwd: string) => Conversation | null): Found {
  const matched = matches(host, names, '', wanted);
  return (matched?.conversations ?? []).slice(0, 8).map(entry => {
    const coordinator = entry.kind === 'project' ? coordinatorOf?.(entry.cwd) : null;
    const receiverId = coordinator && coordinator.id !== entry.id ? coordinator.id : entry.id;
    return { id: entry.id, title: entry.title, agent: entry.agent, cwd: entry.cwd, receiverId, ...(matched?.former ? { former: true as const } : {}) };
  });
}

/// The coordinator that receives a new conversation asked for in `project` from another machine, if any.
export function lookupProject(host: HostApi, project: string, coordinatorOf: (cwd: string) => Conversation | null): Found {
  const cwd = project.trim() ? folderPath(host.paths.home, project.trim()) : null;
  const coordinator = cwd ? coordinatorOf(cwd) : null;
  return coordinator ? [{ id: coordinator.id, title: coordinator.title, agent: coordinator.agent, cwd: coordinator.cwd, receiverId: coordinator.id }] : [];
}

/// How long another machine has to answer what it has: a list of its projects, or a conversation.
export const ASK_MS = 10_000;

/// A conversation not found here, looked for on the other machines connected now: the one that
/// has it, or what the agent is told instead, naming where each with that name is. By name it goes
/// only to the one conversation called exactly that, once every machine answered: another
/// machine's projects are not this one's, and what went there cannot be taken back.
export async function findAway(host: HostApi, wanted: string): Promise<{ machine: MachineInfo; id: string; receiver: string; former: string | null } | { error: string }> {
  const online = host.machines.list().filter(machine => machine.online);
  const asked = await Promise.all(online.map(machine =>
    within(host.machines.call<Found>(machine.id, 'find', { wanted }), ASK_MS).then(found => ({ machine, found }), () => ({ machine, found: null }))));
  const found = asked.flatMap(({ machine, found }) => (found ?? []).map(entry => ({ machine, entry })));
  const silent = asked.filter(entry => !entry.found).map(entry => entry.machine.name);
  const unasked = silent.length ? ` ${silent.join(', ')} could not be searched: not answering, or its Host is older than this one.` : '';
  const only = found.length === 1 ? found[0]! : null;
  if (only && (only.entry.id === wanted.trim() || (!silent.length && isExactMatch(only.entry, wanted)))) {
    return { machine: only.machine, id: only.entry.id, receiver: only.entry.receiverId ?? only.entry.id, former: only.entry.former ? wanted : null };
  }
  if (found.length) {
    const which = only ? `The only conversation like "${wanted}" is` : `More than one conversation is called "${wanted}":`;
    return { error: `${which} ${found.map(({ machine, entry }) => `${described(entry)} on ${machine.name}`).join('; ')}.${unasked} Give its id and its machine.` };
  }
  const where = ['here', ...online.filter(machine => !silent.includes(machine.name)).map(machine => machine.name)];
  return { error: `No conversation is called "${wanted}" ${where.length > 1 ? `${where.slice(0, -1).join(', ')} or on ${where.at(-1)}` : 'here'}.${unasked} project_conversations lists them.` };
}

/// Confirms the target id and actual receiver (coordinator when redirected, or null when starting a
/// new conversation) on a named remote machine before sending: rejects partial names and failed lookups.
export async function resolveAway(
  host: HostApi, machine: MachineInfo,
  options: { to: string | null; project: string | null; byId: boolean; hasFiles: boolean; backMs: number }
): Promise<{ to: string | null; receiver: string | null | undefined; former: string | null } | { error: string }> {
  const { to, project, byId, hasFiles, backMs } = options;
  let found: Found;
  try {
    found = await findOnMachine(host, machine.id, to ? { wanted: to } : { project }, backMs);
  } catch (error) {
    if (olderHost(error, 'find')) {
      if (hasFiles) return { error: olderText(machine.name) };
      if (byId || !to) return { to, receiver: undefined, former: null };
    }
    return { error: `${machine.name} could not be searched${to ? ` for "${to}"` : ''}: ${errorText(error)}` };
  }
  if (!to) return { to: null, receiver: found[0]?.receiverId ?? found[0]?.id ?? null, former: null };
  if (!found.length) return { error: `No conversation is called "${to}" on ${machine.name}. project_conversations lists them on ${machine.name}.` };
  if (found.length > 1) return { error: `More than one conversation is called "${to}" on ${machine.name}: ${found.map(entry => described(entry)).join('; ')}. Give its id.` };
  const only = found[0]!;
  if (!isExactMatch(only, to)) return { error: `The only conversation like "${to}" on ${machine.name} is ${described(only)}. Give its id.` };
  return { to: only.id, receiver: only.receiverId ?? only.id, former: only.former ? to : null };
}

async function findOnMachine(host: HostApi, machine: string, params: unknown, backMs: number): Promise<Found> {
  for (;;) {
    try {
      return await within(host.machines.call<Found>(machine, 'find', params), ASK_MS);
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'gone' || !await host.machines.ready(machine, backMs)) throw error;
    }
  }
}

function described(entry: { id: string; title: string; agent: string; cwd: string }): string {
  return `${entry.id} ("${entry.title}", ${entry.agent}, in ${entry.cwd})`;
}

export function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('没有回应')), ms).unref())]);
}

function normalized(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

/// A conversation as the list gives it: how full its context is, and the worktree it works in
/// with whether its branch is merged into the main line.
export async function entry(names: Names, conversation: Conversation, self: string | null) {
  const own = standing(conversation);
  const former = names.former(conversation);
  const worktree = kept(conversation).worktree;
  const context = conversation.context;
  return {
    conversationId: conversation.id, title: conversation.title, ...(former.length ? { formerTitles: former } : {}),
    ...(own ? { role: own.role, ...(own.duty ? { duty: own.duty } : {}), ...(own.coordinator ? { coordinator: true } : {}) } : {}),
    agent: conversation.agent, model: conversation.model, effort: conversation.effort, status: conversation.status,
    ...(context?.maxTokens ? { contextUsed: `${Math.round(context.usedTokens / context.maxTokens * 100)}%` } : {}),
    ...(worktree ? { worktree: { path: worktree.path, branch: worktree.branch, merged: await isMerged(worktree) } } : {}),
    activityAt: conversation.activityAt, ...(conversation.id === self ? { this: true } : {})
  };
}

/// The projects on this machine, the caller's first; by the names the apps show them by. Without
/// a query the caller's lists its conversations and the others only say what they have: agents
/// read the list again with every later call. `release` says who is releasing a project, when one is.
export async function projects(host: HostApi, names: Names, self: Conversation | null, query: string, release: (cwd: string) => unknown) {
  const words = normalized(query);
  const found = new Map<string, Conversation[]>();
  for (const conversation of host.read.conversations()) {
    if (conversation.parentId || conversation.kind !== 'project') continue;
    found.set(conversation.cwd, [...(found.get(conversation.cwd) ?? []), conversation]);
  }
  const ordered = [...found].sort(([one], [other]) => Number(other === self?.cwd) - Number(one === self?.cwd));
  const recent = new Date(Date.now() - QUIET_MS).toISOString();
  const listed = await Promise.all(ordered.map(async ([path, conversations]) => {
    const name = host.read.projectName(path);
    const own = path === self?.cwd;
    const releasing = release(path);
    const about = { machine: host.info.name, project: path, name, ...(releasing ? { release: releasing } : {}) };
    if (!words && !own) return { ...about, ...summary(conversations) };
    const named = !words || path.toLowerCase().includes(words) || name.toLowerCase().includes(words);
    const shown = named ? conversations : conversations.filter(entry => [entry.title, ...names.former(entry), standing(entry)?.role, standing(entry)?.duty]
      .some(text => text && normalized(text).includes(words)));
    if (!shown.length) return null;
    const inDetail = (conversation: Conversation, index: number) => (words !== '' && index < DETAILED)
      || (own && (conversation.id === self?.id || conversation.status === 'running' || conversation.activityAt >= recent || Boolean(standing(conversation)?.coordinator)));
    return {
      ...about,
      conversations: await Promise.all(coordinatorFirst(shown).map((conversation, index) =>
        inDetail(conversation, index) ? entry(names, conversation, self?.id ?? null) : { conversationId: conversation.id, title: conversation.title }))
    };
  }));
  return listed.filter(Boolean);
}

/// What another project has: its coordinator, how many conversations, and how many run now.
function summary(conversations: Conversation[]) {
  const coordinator = conversations.find(conversation => standing(conversation)?.coordinator);
  const running = conversations.filter(conversation => conversation.status === 'running').length;
  return {
    ...(coordinator ? { coordinator: { conversationId: coordinator.id, title: coordinator.title } } : {}),
    count: conversations.length, ...(running ? { running } : {})
  };
}

/// The folder of a project a new conversation starts in: one that exists, or one made for it, as
/// this machine reads the name; `undo` takes away the folders made for it when the conversation did
/// not start, from the project's up, each only while empty: something may have come into one since.
export async function projectFolder(host: HostApi, folder: string): Promise<{ path: string; undo(): Promise<void> }> {
  const path = folderPath(host.paths.home, folder.trim());
  if (!path) throw new Error('Give the project a folder name without slashes, or its full path.');
  if (inChats(host.paths.chatRoot, path)) throw new Error("That is in the chats' own folder, not a project.");
  const made = await mkdir(path, { recursive: true }).catch((error: NodeJS.ErrnoException) => {
    throw new Error(`Could not make ${path}: ${error.code ?? error.message}.`);
  });
  return {
    path,
    undo: async () => {
      if (!made) return;
      for (let current = path; ; current = dirname(current)) {
        if (!await rmdir(current).then(() => true, () => false) || current === made) return;
      }
    }
  };
}

/// The agents a new conversation can run on here, with their models and efforts.
export async function agentChoices(host: HostApi) {
  return (await host.agents()).filter(agent => agent.available).map(agent => ({
    agent: agent.id, name: agent.name,
    models: agent.models.map(model => ({ model: model.id, ...(model.efforts.length ? { efforts: model.efforts } : {}), ...(model.default ? { default: true } : {}) }))
  }));
}
