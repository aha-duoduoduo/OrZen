import { randomUUID } from 'node:crypto';
import type { HostApi } from '../../contracts/extensions.ts';
import type { Conversation } from '../../contracts/records.ts';
import { HostError } from '../../contracts/errors.ts';
import { inheritedPermission } from '../shared/conversations.ts';
import { optional } from '../../contracts/extensions.ts';
import { heirOf } from './answers.ts';
import { coordinatorFirst, find, keep, kept, project, reachable, standing, type Names, type Standing } from './directory.ts';
import type { Messaging } from './messaging.ts';
import { chosenRun, runName, runOf, startingEffort, type Run } from './settings.ts';
import { Board } from './board.ts';

export interface Release {
  conversationId: string;
  since: string;
  note: string;
  /// Conversations whose release_begin it refused, told as it ends.
  waiting?: string[];
}

const RELEASE_ENDED = '发布已经结束，之前被它挡住的合并现在可以做了：先调用 release_begin，合并后调用 release_end，再把结果告诉在等它的对话。已经不用合并的，不用回答。';

export const COORDINATING = [
  'As the coordinator you keep the task board (team_tasks, team_task_add, team_task_update) and give each piece of work to the conversation whose role covers it.',
  'Draw roles by the result each answers for, such as the playback experience or the app\'s releases, not by technology or files, and keep them few: each role more is one more retelling, and every handover loses detail. Merge two roles that keep passing the same kind of problem to each other; split one only when it holds frequent work of a very different kind. Work done again and again by a set procedure (test runs, installs, daily checks) is of that kind: give it a role of its own on a light model from the start, not a turn of the conversation that builds. Checks on a schedule run there too, never in your own conversation (one that must notice what no rule names, in figures or pictures, needs a strong model, and is kept cheap by a conversation that holds nothing else): all well, that turn ends with nothing_new, and only what is off or needs deciding is sent to you. One command is cheapest run by whoever made the change; hand over what takes many steps.',
  'While members work, look at the task board and the main line yourself from time to time (schedule_followup) rather than only waiting: a member can finish without its answer reaching you.',
  'Every round costs a build, a test run and the whole context read again, so make few of them. Send a problem to the conversation that covers it as soon as you have it, never held back to fill a batch: sent while it works, it joins that turn and is fixed and verified with the rest. Say what the result must be, not which cases to test. Testing has three places: whoever makes a change verifies that change, once, when all of it is done; when changes of several members are to be installed and touch the same behaviour or the same code, one conversation you name checks, once, what they do together and not again what each verified, and changes that have nothing to do with each other need no such check, only that the whole builds; the project\'s full checks run before a release. Ask for no test beyond these, and have no member test again what another verified. What can lose data, or touches deletion, rights, keys or updates, still gets its test and another model\'s look. A problem that comes back reopens its task instead of adding one, and before it is changed again its cause is to be found, with what shows it.',
  'Choose an agent, model and effort by the work a conversation has now, not by the hardest it ever had. Building something from nothing, finding problems nobody points out, a cause that resists and changes that can lose data take the strongest model; work with a clear goal, whose mistakes tests, screenshots or checks catch, a lighter one; a set procedure or a check set off by a threshold, the lightest. An agent the user is still trying out gets no problem-finding work. Go up when the same kind of work keeps failing, and come down as soon as the hard part is over.',
  'What a change costs, for you to weigh: another effort, up or down, keeps the conversation\'s cache; another model reads its whole context again at full price; another agent is also told the history anew; compacting costs a turn and drops detail; a new conversation starts empty and knows only its briefing; a cache nobody read for an hour or so is gone, and the next call reads everything again. So a small follow-up to the same code is usually cheapest where it is, at a lower effort, and a lighter model pays once much clear work is left. Decide from how the conversation stands, and again when that changes. team_set_agent changes a role from its next turn; role_handover and conversation_send take an agent, model and effort for a new conversation.',
  'team_usage shows how each conversation here stands: what it runs on, how much of the weekly allowance it used today and in seven days, how full its context is, how long ago its cache was last read, how often it built and tested, and what each agent has left. Worth a look before you give out a large piece of work, when an allowance goes faster than the work explains, and when a conversation has been at it for long. What follows is yours to judge: compact it, hand its role to a new conversation, change its model, raise or lower its effort, or leave it as it is.',
  'contextUsed (project_conversations) is measured against that conversation\'s own compaction point (its whole window when it has none): at 100% it compacts by itself, yours too, so a high figure alone is no reason to hand a role over. A long context is read again on every call: for a task that does not need what the conversation did before, compact with conversation_send or team_task_add (what to keep, or yes), or a new conversation, is often cheaper.',
  'When the tasks of a release are done, or the user asks for one, ask each conversation that worked on it whether its work is merged into the main line, its worktree and branch removed, and nothing left uncommitted or still changing (project_conversations shows each worktree and whether its branch is merged). Then call release_begin, run the project\'s full checks on the main line, release as the project\'s documents say, call release_end, and tell the user what the release holds, what each conversation did, the checks and their results, and what is left. Do not ask the user before releasing unless they asked you to.',
  'A turn the user started reaches them as it ends: answer in it what you can answer now, then give members work. Do not end it having only sent messages.',
  'A turn another conversation started (a member\'s message, its answer, a notice) is quiet: the user is not notified and sees only its line, and when you have nothing for its sender, end it with nothing_new so that no answer wakes it. What in it is for the user, such as the work they asked for all done, a release out, or a decision waiting for them, goes whole into notify_user\'s `message`, written to them (what to decide, the figures, the reasons): it is all they see of the turn. Not a member\'s acknowledgement or progress. When a member\'s answer settles what the user asked, tell them so in the turn that answer starts. Members pass you what they have for the user, and their failures; you decide what the user hears.',
  'A message from another project meant for one of your conversations comes to you: do it, or give it to the role that covers it. Work of yours for another project goes to that project\'s coordinator.'
].join(' ');

export class Team {
  #host: HostApi;
  #names: Names;
  #messaging: Messaging;
  readonly board: Board;
  #naming = new Set<string>();

  constructor(host: HostApi, names: Names, messaging: Messaging) {
    this.#host = host;
    this.#names = names;
    this.#messaging = messaging;
    this.board = new Board(host, names, messaging, { members: cwd => this.members(cwd), releaseEntry: cwd => this.releaseEntry(cwd), changed: cwd => this.#changed(cwd) });
  }

  /// Gives a conversation its role, or takes it away; a coordinator is the only one in its project.
  /// The role is the conversation's name from now on, as a model names it, so the apps show the
  /// change as they show a title a model gave (2026-11-17 user's request: the name it had means
  /// nothing once it has a role). `duty` says what the role covers; left out, it stays as it was.
  setStanding(conversationId: string, role: string | null, coordinator = false, duty?: string | null): Conversation {
    const host = this.#host;
    const conversation = host.read.requireConversation(conversationId);
    if (conversation.parentId) throw new HostError('invalid', '子代理不能担任角色');
    let name = role?.trim() ?? '';
    if (!name && coordinator) name = this.coordinatorName(conversation.cwd);
    if (name && !duty && (SPLIT.test(name) || (coordinator && COORDINATING_WORD.test(name)))) {
      const split = splitRole(name, coordinator);
      name = split.name;
      if (split.duty !== split.name) duty = split.duty;
    }
    if (name && coordinator) {
      for (const other of this.members(conversation.cwd)) {
        if (other.id !== conversation.id && standing(other)?.coordinator) keep(host, other.id, { coordinator: undefined });
      }
    }
    const described = duty === undefined ? standing(conversation)?.duty : duty?.trim();
    this.#naming.add(conversation.id);
    try {
      if (name && conversation.title !== name) host.setTitle(conversation.id, name, { replacing: true });
      keep(host, conversation.id, { role: name || undefined, coordinator: name && coordinator ? true : undefined, duty: name && described ? described : undefined });
    } finally {
      this.#naming.delete(conversation.id);
    }
    this.#changed(conversation.cwd);
    return host.read.requireConversation(conversation.id);
  }

  followRename(changed: Conversation): void {
    if (this.#naming.has(changed.id)) return;
    const conversation = this.#host.read.conversation(changed.id);
    const own = conversation ? standing(conversation) : null;
    if (!conversation || !own || conversation.titleSource !== 'user' || !conversation.title.trim() || conversation.title === own.role) return;
    keep(this.#host, conversation.id, { role: conversation.title.trim() });
    this.#changed(conversation.cwd);
  }

  /// Roles written as "name: what it covers" or "name (what it covers)", given before the role
  /// became the name or by an agent that wrote it so: the name goes before, the whole is kept as what
  /// it covers, and the conversation takes the name. A coordinator's says nothing of coordinating,
  /// which its mark shows. Those already named are left as they are.
  nameRoles(): void {
    for (const conversation of reachable(this.#host)) {
      const own = standing(conversation);
      if (!own) continue;
      const { name } = splitRole(own.role, Boolean(own.coordinator));
      if (name === own.role && conversation.title === name) continue;
      this.setStanding(conversation.id, own.role, Boolean(own.coordinator), own.duty ?? null);
    }
  }

  /// What a conversation made the project's coordinator is named when no name is given: the
  /// project's name with “协调” after it, or the project's name alone, as the user chose
  /// (2026-11-29 user's request).
  coordinatorName(cwd: string): string {
    const name = this.#host.read.projectName(cwd);
    return this.#host.settings().coordinatorName === 'project' ? name : `${name} 协调`;
  }

  coordinatorOf(cwd: string): Conversation | null {
    return this.members(cwd).find(entry => standing(entry)?.coordinator) ?? null;
  }

  members(cwd: string): Conversation[] {
    return coordinatorFirst(reachable(this.#host).filter(entry => entry.cwd === cwd && entry.kind === 'project' && !entry.archivedAt));
  }

  release(cwd: string): Release | null {
    const held = this.#host.state.get<Release>('release', project(cwd));
    if (!held) return null;
    const holder = this.#host.read.conversation(held.conversationId);
    if (holder && !holder.deletedAt && !holder.archivedAt) return held;
    this.#endRelease(cwd, held);
    return null;
  }

  /// Wakes those it kept from merging, and only them: before, they slept and looked again and
  /// again (1.1 hours on 2026-12-25).
  #endRelease(cwd: string, held: Release): void {
    const read = this.#host.read;
    this.#host.state.set('release', null, project(cwd));
    this.#changed(cwd);
    const holder = read.conversation(held.conversationId);
    for (const id of new Set((held.waiting ?? []).map(waiting => heirOf(this.#host, waiting)))) {
      const target = read.conversation(id);
      if (!target || target.archivedAt || target.deletedAt) continue;
      // One deleted can send nothing any more.
      const told = holder
        ? this.#messaging.tell(holder, target, RELEASE_ENDED, { now: true })
        : this.#host.send({ requestId: `release:${randomUUID()}`, conversationId: id, text: RELEASE_ENDED });
      void told.catch(error => this.#host.log('release.wake.failed', { conversationId: id, error: String(error) }));
    }
  }

  releaseEntry(cwd: string) {
    const held = this.release(cwd);
    if (!held) return null;
    return { conversationId: held.conversationId, title: this.#host.read.conversation(held.conversationId)?.title ?? '', since: held.since, ...(held.note ? { note: held.note } : {}) };
  }

  turnNote(conversation: Conversation): string | null {
    if (conversation.parentId || conversation.kind !== 'project') return null;
    const host = this.#host;
    const notes: string[] = [];
    const own = standing(conversation);
    const seen = host.state.get<Standing>('roleSeen', conversation.id);
    if ((own?.role ?? null) !== (seen?.role ?? null) || (own?.duty ?? null) !== (seen?.duty ?? null) || Boolean(own?.coordinator) !== Boolean(seen?.coordinator)) {
      host.state.set('roleSeen', own, conversation.id);
      notes.push(own ? `Your role in this project is now "${own.role}"${own.duty ? ` (${own.duty})` : ''}, which is also this conversation's name${own.coordinator ? ', and you coordinate its conversations' : ''}. ` +
        (own.coordinator ? COORDINATING : 'Take on what it covers; other conversations send you that work.') : 'You no longer have a role in this project.');
    }
    const held = this.release(conversation.cwd);
    if (held && held.conversationId !== conversation.id) {
      const holder = host.read.conversation(held.conversationId);
      notes.push(`Conversation ${held.conversationId} ("${holder?.title ?? ''}") is releasing this project since ${held.since}${held.note ? ` (${held.note})` : ''}. ` +
        'Until it calls release_end, do not merge into the main line and do not deploy; go on in your own branch. ' +
        'When your work is ready to merge, call release_begin all the same: it is refused, and you are woken as the release ends.');
    }
    return notes.length ? notes.join('\n\n') : null;
  }

  forget(conversation: Conversation): void {
    const held = this.#host.state.get<Release>('release', project(conversation.cwd));
    if (held?.conversationId === conversation.id && (conversation.deletedAt || conversation.archivedAt)) this.#endRelease(conversation.cwd, held);
  }

  register(): void {
    const host = this.#host;
    this.board.register();
    const target = (self: Conversation, wanted: unknown) => {
      const name = optional(wanted);
      if (!name) return self;
      const found = find(host, this.#names, self.cwd, name);
      if ('error' in found) throw new Error(found.error);
      return found.conversation;
    };

    host.tool({
      name: 'team_set_role',
      description: [
        'Gives a conversation of the project its role, which becomes its name: a short name for what it is responsible for from now on, in the user\'s language, such as "每日巡检" or "Android 播放内核", with `duty`, a sentence on what that covers.',
        'This conversation when `conversation` is left out. An empty role takes it away. With coordinator, it coordinates the project\'s conversations (one does): its mark says so, so its name says what it looks after, never that it coordinates.'
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: {
          role: { type: 'string', description: 'A few words; the conversation is renamed to it.' },
          duty: { type: 'string', description: 'What the role covers, one sentence.' },
          conversation: { type: 'string', description: 'Its name or id.' },
          coordinator: { type: 'boolean' }
        },
        required: ['role']
      },
      call: async (args, context) => {
        const self = host.read.requireConversation(context.conversationId);
        const conversation = target(self, args.conversation);
        const before = conversation.title;
        const updated = this.setStanding(conversation.id, String(args.role ?? ''), args.coordinator === true, typeof args.duty === 'string' ? args.duty : undefined);
        const own = standing(updated);
        return own ? `"${before}" is now "${own.role}"${own.coordinator ? ', the coordinator' : ''}, and named so. It learns so when its next turn starts.` : `"${updated.title}" has no role now.`;
      }
    });

    host.tool({
      name: 'role_handover',
      description: [
        'Hands this conversation\'s role to a new conversation in the project when this one has grown long: its tasks, its worktree, its release and its coordinating go with it, and this conversation is archived when this turn ends.',
        '`summary` is the new one\'s first message: what it needs to go on with the role, the state of the work, decisions, open questions and where things are, since it sees nothing of this conversation.',
        'Archiving ends what still runs for this conversation in the background, and the new one hears nothing of it, so it is refused while something does: wait until you are told what it came to, or stop what is not needed, then hand over. With `end_background` it is ended with this conversation; say in the summary what the new one is to start again.',
        'It runs on this conversation\'s agent, model and effort unless given others, as project_conversations with agents: true lists them.'
      ].join(' '),
      inputSchema: {
        type: 'object',
        properties: { summary: { type: 'string' }, end_background: { type: 'boolean' }, agent: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' } },
        required: ['summary']
      },
      call: async (args, context) => {
        const self = host.read.requireConversation(context.conversationId);
        const summary = String(args.summary ?? '').trim();
        if (!summary) return { text: 'Give the summary the new conversation starts from.', isError: true };
        if (args.end_background !== true && host.read.backgroundTasks(self.id)) {
          return { text: 'Not handed over: work of this conversation still runs in the background, or what it came to is still to reach you, and both end when this conversation is archived. Wait for it, or stop what is not needed, then hand over again; or pass end_background to end it.', isError: true };
        }
        const run = optional(args.agent) || optional(args.model) || optional(args.effort) ? await chosenRun(host, runOf(self), args) : null;
        if (run && 'error' in run) return { text: run.error, isError: true };
        // A role keeps the effort set for its work (2026-12-26 coordinator's rule), unless the agent
        // or model it goes to cannot: then it starts as any conversation another one starts.
        if (run && !optional(args.effort) && (run.agent !== self.agent || run.effort !== runOf(self).effort)) run.effort = await startingEffort(host, run.agent, run.model);
        const reached = await this.handover(self, summary, run);
        return `"${reached.title}" (${reached.id}) takes over the role "${standing(reached)?.role}", with what went with it, on ${runName(await host.agents(), runOf(reached))}. ` +
          'This conversation is archived when this turn ends: finish what you are doing and end your turn.';
      }
    });

    host.tool({
      name: 'release_begin',
      description: "Says this conversation is releasing the project now (building, publishing, deploying what is on the main line). Until release_end, the project's other conversations are told not to merge into the main line or deploy. Refused while another conversation is releasing; you are then woken when that release ends.",
      inputSchema: { type: 'object', properties: { note: { type: 'string', description: 'What is being released.' } } },
      call: async (args, context) => {
        const self = host.read.requireConversation(context.conversationId);
        const held = this.release(self.cwd);
        if (held && held.conversationId !== self.id) {
          host.state.set('release', { ...held, waiting: [...new Set([...held.waiting ?? [], self.id])] } satisfies Release, project(self.cwd));
          return {
            text: `Conversation ${held.conversationId} ("${host.read.conversation(held.conversationId)?.title ?? ''}") is releasing this project since ${held.since}. A message wakes you as it ends: ` +
              'do not sleep or check for it. Go on with other work, or end your turn and say what is left to merge.',
            isError: true
          };
        }
        host.state.set('release', { ...held, conversationId: self.id, since: new Date().toISOString(), note: String(args.note ?? '') } satisfies Release, project(self.cwd));
        this.#changed(self.cwd);
        return 'The project is marked as being released by this conversation. Call release_end when the release is done or given up.';
      }
    });

    host.tool({
      name: 'release_end',
      description: 'Ends the release this conversation began with release_begin.',
      inputSchema: { type: 'object', properties: {} },
      call: async (_args, context) => {
        const self = host.read.requireConversation(context.conversationId);
        const held = this.release(self.cwd);
        if (held && held.conversationId !== self.id) return { text: `Conversation ${held.conversationId} is releasing this project, not this one.`, isError: true };
        if (held) this.#endRelease(self.cwd, held);
        return 'The release is ended.';
      }
    });

    host.method('team', params => {
      const cwd = String(params.cwd ?? '');
      if (!cwd) throw new HostError('invalid', '缺少项目');
      return {
        conversations: this.members(cwd).map(conversation => ({
          conversationId: conversation.id, title: conversation.title, agent: conversation.agent, model: conversation.model,
          status: conversation.status, role: standing(conversation)?.role ?? null, duty: standing(conversation)?.duty ?? null,
          coordinator: Boolean(standing(conversation)?.coordinator)
        })),
        tasks: this.board.tasks(cwd),
        release: this.releaseEntry(cwd),
        coordinatorName: this.coordinatorName(cwd)
      };
    });
    host.method('setRole', params => {
      const updated = this.setStanding(String(params.conversationId ?? ''), typeof params.role === 'string' ? params.role : null, params.coordinator === true,
        typeof params.duty === 'string' ? params.duty : undefined);
      return { conversationId: updated.id, title: updated.title, role: standing(updated)?.role ?? null, duty: standing(updated)?.duty ?? null, coordinator: Boolean(standing(updated)?.coordinator) };
    });
  }

  async handover(self: Conversation, summary: string, given: Run | null = null): Promise<Conversation> {
    const host = this.#host;
    const own = standing(self);
    if (!own) throw new HostError('invalid', '这个对话没有角色可以交接');
    const text = `${summary}\n\n你从对话「${self.title}」接手这个项目里“${own.role}”的角色${own.coordinator ? '，并负责协调项目里的对话' : ''}。`;
    const run = given ?? runOf(self);
    const reached = await host.createConversation({ ...run, permissionMode: inheritedPermission(self, run.agent), kind: 'project', cwd: self.cwd }, own.role);
    const worktree = kept(self).worktree;
    keep(host, self.id, { role: undefined, coordinator: undefined, duty: undefined, worktree: undefined });
    this.setStanding(reached.id, own.role, Boolean(own.coordinator), own.duty ?? null);
    if (worktree) keep(host, reached.id, { worktree });
    this.board.passOn(self.cwd, self.id, reached.id);
    const held = this.release(self.cwd);
    if (held?.conversationId === self.id) host.state.set('release', { ...held, conversationId: reached.id }, project(self.cwd));
    host.state.set('heir', reached.id, self.id);
    host.state.set('archiveAfterTurn', true, self.id);
    await this.#messaging.send(self, host.read.requireConversation(reached.id), text, { kind: 'notice' });
    return host.read.requireConversation(reached.id);
  }

  archiveIfHandedOver(conversation: Conversation, attempt = 0): void {
    const host = this.#host;
    if (!host.state.get<boolean>('archiveAfterTurn', conversation.id)) return;
    setTimeout(() => void host.archive(conversation.id, true)
      .then(() => host.state.set('archiveAfterTurn', null, conversation.id))
      .catch(error => {
        if (attempt < 5) return this.archiveIfHandedOver(conversation, attempt + 1);
        host.log('handover.archive.failed', { conversationId: conversation.id, error: String(error) });
      }), attempt ? 2_000 : 0).unref();
  }

  #changed(cwd: string): void {
    this.#host.push({ all: true }, 'teamChanged', { cwd });
  }

}

/// A role written before the role was the name: what comes before a colon or a bracket is the name,
/// the whole what it covers. A coordinator's drops the word for coordinating, and its name is the
/// first of the things it looks after.
const SPLIT = /[：:（(]/;
const COORDINATING_WORD = /^(?:总)?协调/;

export function splitRole(role: string, coordinator: boolean): { name: string; duty: string } {
  let text = role.trim();
  if (coordinator) text = text.replace(/^(?:总)?协调(?:者|员|人)?\s*[：:，,、\-—]?\s*/, '').trim() || text;
  let name = (/^(.+?)\s*[：:（(]/.exec(text)?.[1] ?? text).trim();
  if (coordinator) name = name.split(/[，,、；;]/)[0]!.trim() || name;
  return { name, duty: text };
}
