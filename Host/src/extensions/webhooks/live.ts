import type { HostReader } from '../../contracts/extensions.ts';
import type { Conversation, Item, MachineRequest, Sender, Turn } from '../../contracts/records.ts';
import { isCompactCommand } from '../../contracts/agents.ts';
import { translate } from '../../contracts/language.ts';

/// How long a turn that ended, unread, stays in the live summary.
export const LIVE_ENDED_MS = 15 * 60_000;
/// The most conversations a machine tells of; the phone shows four.
const MOST = 8;
/// The most requests told of a conversation waiting for the user.
const MOST_REQUESTS = 3;

export type LiveState = 'running' | 'waiting' | 'failed' | 'done';

/// A request the phone's Live Activity can show, and answer when `decisions` names the answers.
export interface LiveRequest {
  id: string;
  /// The conversation it was made in: a team member's, answered there.
  conversation: string;
  /// That conversation's title: the phone shows it after a project's name.
  title: string;
  kind: string;
  /// What a permission is for (`command`, `file_change`, `file_read`, a tool), which picks its
  /// mark as on the app's request card.
  action: string | null;
  summary: string;
  /// The summary in English, when the Host wrote it and has it in English.
  english?: string;
  decisions: string[];
}

/// One thing the iPhone's Live Activity follows: a project, all its
/// conversations as one, or a chat on its own. Running, waiting for the user, or ended unread a
/// little while ago; since when it runs, when it ended. `id` is the conversation a tap opens.
export interface LiveItem {
  id: string;
  /// The project's name, or the chat's title.
  title: string;
  /// The project's folder, which names its icon on the phone; null for a chat.
  project: string | null;
  state: LiveState;
  startedAt: string;
  endedAt: string | null;
  requests?: LiveRequest[];
  /// The agent of each of its conversations still going (working, or waiting for the user), one
  /// a conversation: the phone shows their marks and how many.
  agents: string[];
  /// The machine's own requests, in no conversation (a system dialog no conversation asked), as
  /// one item by the machine's name: the phone draws the machine, and a tap opens the app.
  machine?: true;
}

/// The id of the machine's own item, which no conversation has.
export const MACHINE_ITEM = 'machine';

/// One conversation as it counts towards its project.
interface Followed {
  id: string;
  title: string;
  /// The folder of the project it is listed under (the repository, for one in a worktree); null for a chat.
  cwd: string | null;
  /// Its place in its project's team (`ext.relay`), if it has one.
  role: 'member' | 'coordinator' | null;
  /// Its harness: the agent, and how it runs when not its first way.
  agent: string;
  state: LiveState;
  startedAt: string;
  endedAt: string | null;
  requests: LiveRequest[];
}

/// What a conversation goes on with that still counts as running: work left in the background, a
/// subagent working, the next queued message. A wake-up or follow-up set for later does not.
const GOES_ON = new Set(['background', 'subagent', 'queue']);

/// How much a state asks of the user: a request first, then work going on, then what stopped
/// (the user, 2026-11-27: waiting for a yes, for a reply, working, stopped).
const URGENCY: Record<LiveState, number> = { waiting: 0, running: 1, failed: 2, done: 2 };
const time = (item: { startedAt: string; endedAt: string | null }) => item.endedAt ?? item.startedAt;

/// This machine's conversations the Live Activity follows, kept as they change: only those the
/// lists show (not a subagent's, not put away). Each change costs one conversation's latest turn.
/// The unit is the project (the user, 2026-11-27): a project's conversations show as one item,
/// its icon and name, the most pressing state among them, running since the earliest of those
/// running, every request still answerable. A chat outside any project shows as itself.
export class Live {
  #followed = new Map<string, Followed>();
  #read: HostReader;
  /// The machine's name as it is now, its own item's title: the owner can rename it.
  #name: () => string;
  #machine: MachineRequest[] = [];

  constructor(read: HostReader, name: () => string, now = Date.now()) {
    this.#read = read;
    this.#name = name;
    for (const conversation of read.conversations()) this.track(conversation, now);
  }

  track(conversation: Conversation, now = Date.now()): void {
    const followed = this.#follow(conversation, now);
    if (followed) this.#followed.set(conversation.id, followed);
    else this.#followed.delete(conversation.id);
  }

  /// The machine's own requests still waiting, as the Host says on each change.
  machine(requests: MachineRequest[]): void {
    this.#machine = requests;
  }

  /// Waiting first, then running, then what stopped, newest first; ended ones past their time
  /// left out. The machine's own requests are one item more, waiting since the oldest of them.
  items(now = Date.now()): LiveItem[] {
    const groups = new Map<string, Followed[]>();
    for (const followed of this.#followed.values()) {
      if (followed.endedAt !== null && now - Date.parse(followed.endedAt) >= LIVE_ENDED_MS) continue;
      const key = followed.cwd === null ? `chat:${followed.id}` : `project:${followed.cwd}`;
      groups.set(key, [...groups.get(key) ?? [], followed]);
    }
    return [...groups.values()].map(members => this.#asOne(members)).concat(this.#machineItem())
      .sort((a, b) => URGENCY[a.state] - URGENCY[b.state] || time(b).localeCompare(time(a)))
      .slice(0, MOST);
  }

  /// A project's conversations as one: the state of the most pressing (a failure among those
  /// stopped), running since the earliest that runs, the requests answerable here first. A tap
  /// opens the most pressing, or the team's coordinator for one of its members.
  #asOne(members: Followed[]): LiveItem {
    // Among those stopped, one that failed comes before one done: what shows, and what a tap opens.
    const failedFirst = (a: Followed, b: Followed) => Number(b.state === 'failed') - Number(a.state === 'failed');
    const ordered = [...members].sort((a, b) => URGENCY[a.state] - URGENCY[b.state] || failedFirst(a, b) || time(b).localeCompare(time(a)));
    const first = ordered[0]!;
    const running = members.filter(member => member.state === 'running');
    const stopped = first.state === 'failed' || first.state === 'done';
    const state = first.state;
    const startedAt = first.state === 'running' ? running.map(member => member.startedAt).sort()[0]! : first.startedAt;
    const requests = members.filter(member => member.requests.length).sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .flatMap(member => member.requests).sort((a, b) => Number(!a.decisions.length) - Number(!b.decisions.length)).slice(0, MOST_REQUESTS);
    const lead = members.find(member => member.role === 'coordinator');
    const id = first.role === 'member' && lead ? lead.id : first.id;
    const title = first.cwd === null ? first.title : this.#read.projectName(first.cwd);
    // Going: working, or waiting for the user's answer in the middle of its turn; not what stopped.
    const agents = members.filter(member => member.state === 'running' || member.state === 'waiting').map(member => member.agent);
    return { id, title, project: first.cwd, state, startedAt, endedAt: stopped ? first.endedAt : null, ...requests.length ? { requests } : {}, agents };
  }

  /// The machine's own requests as one item: those with a button to allow and one to refuse
  /// first (answered from the phone), then those answered in the app (a password asked).
  #machineItem(): LiveItem[] {
    if (!this.#machine.length) return [];
    const requests = [...this.#machine].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(request => liveRequest(request, ''))
      .sort((a, b) => Number(!a.decisions.length) - Number(!b.decisions.length)).slice(0, MOST_REQUESTS);
    const startedAt = this.#machine.map(request => request.createdAt).sort()[0]!;
    return [{ id: MACHINE_ITEM, title: this.#name(), project: null, state: 'waiting', startedAt, endedAt: null, requests, agents: [], machine: true }];
  }

  #follow(conversation: Conversation, now: number): Followed | null {
    if (conversation.parentId || conversation.deletedAt || conversation.archivedAt) return null;
    const running = conversation.status === 'running' || (conversation.status === 'idle' && GOES_ON.has(conversation.continues ?? ''));
    const unread = conversation.readAt === null || conversation.readAt < conversation.activityAt;
    // Idle, read or long done: nothing to follow, and no turn to read for it.
    if (conversation.status === 'idle' && !running && (!unread || now - Date.parse(conversation.activityAt) >= LIVE_ENDED_MS)) return null;
    const turn = this.#read.latestTurn(conversation.id);
    // Work nobody waits on would start the activity, buzzing the phone for nothing (the user,
    // 2026-11-27); a request it makes, or a message the user joined it with, is theirs to follow.
    if (turn && unattended(turn) && conversation.status !== 'waiting' && !this.#joined(turn)) return null;
    const base = {
      id: conversation.id, title: conversation.title, cwd: conversation.kind === 'project' ? conversation.project ?? conversation.cwd : null,
      role: roleOf(conversation), agent: conversation.agent, startedAt: turn?.createdAt ?? conversation.activityAt, requests: [] as LiveRequest[]
    };
    if (conversation.status === 'waiting') {
      const requests = this.#read.pendingRequests(conversation.id).slice(0, MOST_REQUESTS).map(item => liveRequest(item, conversation.title));
      return { ...base, state: 'waiting', endedAt: null, requests };
    }
    if (running) return { ...base, state: 'running', endedAt: null };
    if (!turn || conversation.lastTurnStatus === 'interrupted') return null;
    const failed = conversation.lastTurnStatus === 'failed';
    // A turn a restart cut goes on by itself; one cut by the plan's limit, once the limit lifts.
    if (failed && (turn.failure?.class === 'host_restart' || turn.failure?.class === 'usage_limit')) return null;
    const endedAt = turn.durationMs === null ? conversation.activityAt : new Date(Date.parse(turn.createdAt) + turn.durationMs).toISOString();
    return { ...base, state: failed ? 'failed' : 'done', endedAt };
  }

  #joined(turn: Turn): boolean {
    return this.#read.turnItems(turn.id, 'user').some(item => (item.data.from as Sender | undefined)?.kind === 'user');
  }
}

/// A turn nobody sent to have work done: a compaction the user did not ask for (the Host's, after
/// a conversation sat idle until its cache was about to lapse, `extensions/idle-compaction`, or one
/// another conversation asked for before its message), a schedule's message or follow-up
/// (`extensions/automation`), a wake-up the agent set for itself. Every other turn the Host or a
/// conversation starts, a team member's message or a subagent's result, is work an agent does.
function unattended(turn: Turn): boolean {
  if (turn.from.kind === 'user') return false;
  return isCompactCommand(turn.input.text) || turn.wakeup === true
    || (turn.ext.automation as { reason?: unknown } | undefined)?.reason === 'scheduled';
}

/// A conversation's place in its project's team, as the relay extension keeps it on the
/// conversation (`ext.relay`: its role, and whether it coordinates); null without a role.
function roleOf(conversation: Conversation): Followed['role'] {
  if (conversation.kind !== 'project') return null;
  const relay = conversation.ext.relay as { role?: unknown; coordinator?: unknown } | undefined;
  return typeof relay?.role === 'string' && relay.role ? relay.coordinator === true ? 'coordinator' : 'member' : null;
}

/// The answers a permission takes, offered as buttons on its notification and on the Live
/// Activity: an agent's as they are, an extension's that grants or refuses allowing and denying;
/// none for a question, a plan or an extension's other requests, answered in the app.
export function requestDecisions(item: Pick<Item, 'data'>): string[] {
  const data = item.data;
  if (data.request !== 'permission') return [];
  // An extension's own buttons: allowed and denied by the two of them that grant the least and
  // refuse (`quick`), which the Host picks when either comes as an answer.
  if (data.choices) return data.quick ? ['allow', 'deny'] : [];
  return data.canAllowForSession ? ['allow', 'allowForSession', 'deny'] : ['allow', 'deny'];
}

/// `english`: the summary in English, for a phone set to English, when the Host wrote it (a
/// question and a plan are the agent's own words).
function liveRequest(item: Item | MachineRequest, title: string): LiveRequest {
  const data = item.data as Record<string, unknown>;
  const summary = requestSummary(item);
  const english = data.request === 'question' || data.request === 'plan' || !summary ? null : translate(summary);
  return {
    // The machine's own is in no conversation: its button answers it by its id alone.
    id: item.id, conversation: 'conversationId' in item ? item.conversationId : '', title, kind: String(data.request ?? ''), action: typeof data.action === 'string' ? data.action : null,
    summary, ...english ? { english } : {}, decisions: requestDecisions(item)
  };
}

/// A request in one line, as the Live Activity shows it under the project's name: a
/// command as it would run, the file a change or a read is of, a question's first question, a
/// plan's first line without its markup, otherwise the permission's title or tool.
export function requestSummary(item: Pick<Item, 'data'>): string {
  const data = item.data;
  if (data.request === 'question') {
    const questions = Array.isArray(data.questions) ? data.questions as { question?: string }[] : [];
    return String(questions[0]?.question ?? '');
  }
  if (data.request === 'plan') {
    const first = String(data.plan ?? '').split('\n').map(line => line.replace(/^\s*(#+|[-*+]|\d+[.)])\s*/, '').replace(/[*_`]/g, '').trim()).find(Boolean);
    return (first ?? '').slice(0, 200);
  }
  const input = (data.input && typeof data.input === 'object' ? data.input : {}) as Record<string, unknown>;
  const command = Array.isArray(input.command) ? input.command.join(' ') : input.command;
  const file = input.file_path ?? input.path ?? input.notebook_path;
  const line = data.action === 'command' && typeof command === 'string' ? command
    : (data.action === 'file_change' || data.action === 'file_read') && typeof file === 'string' ? file
    : String(data.title ?? data.tool ?? '');
  return line.replace(/\s+/g, ' ').trim().slice(0, 200);
}
