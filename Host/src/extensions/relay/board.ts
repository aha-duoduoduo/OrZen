import { randomUUID } from 'node:crypto';
import type { HostApi, MethodContext } from '../../contracts/extensions.ts';
import type { Conversation } from '../../contracts/records.ts';
import { HostError } from '../../contracts/errors.ts';
import { optional } from '../../contracts/extensions.ts';
import { find, project, standing, type Names } from './directory.ts';
import { COMPACT_REFUSED, compactAsked, type Messaging } from './messaging.ts';

// A project's task board: tasks the team's conversations are given, take on and finish, and the
// word to whoever added one, and to the coordinator when a release has nothing left to do.

export type TaskStatus = 'open' | 'claimed' | 'done' | 'blocked';
const STATUSES = new Set<TaskStatus>(['open', 'claimed', 'done', 'blocked']);
const STATUS_NAMES: Record<TaskStatus, string> = { open: '待做', claimed: '已认领', done: '已完成', blocked: '受阻' };

export interface Task {
  id: string;
  title: string;
  details: string;
  /// The conversation it is for.
  for: string | null;
  status: TaskStatus;
  /// The conversation that claimed it.
  owner: string | null;
  note: string;
  /// The release it goes out in, as the coordinator names it.
  release: string | null;
  /// A conversation, or `user`.
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/// What the board needs of the team it belongs to.
export interface TeamView {
  members(cwd: string): Conversation[];
  releaseEntry(cwd: string): unknown;
  /// Tells the apps the project's team changed.
  changed(cwd: string): void;
}

export class Board {
  #host: HostApi;
  #names: Names;
  #messaging: Messaging;
  #team: TeamView;

  constructor(host: HostApi, names: Names, messaging: Messaging, team: TeamView) {
    this.#host = host;
    this.#names = names;
    this.#messaging = messaging;
    this.#team = team;
  }

  tasks(cwd: string): Task[] {
    return this.#host.state.get<Task[]>('board', project(cwd)) ?? [];
  }

  /// The tasks a conversation had, not done, go to the one that takes over its role.
  passOn(cwd: string, from: string, to: string): void {
    const tasks = this.tasks(cwd);
    for (const task of tasks.filter(entry => entry.status !== 'done' && (entry.for === from || entry.owner === from))) {
      if (task.for === from) task.for = to;
      if (task.owner === from) task.owner = to;
    }
    this.#save(cwd, tasks);
  }

  register(): void {
    const host = this.#host;
    host.tool({
      name: 'team_tasks',
      description: "Lists the project's task board: each task, the conversation it is for, its state, its note and its release.",
      inputSchema: { type: 'object', properties: {} },
      call: async (_args, context) => {
        const self = host.read.requireConversation(context.conversationId);
        return JSON.stringify(this.shown(self.cwd), null, 2);
      }
    });

    host.tool({
      name: 'team_task_add',
      description: "Adds a task to the project's board. With `for` (a role, or a conversation's name or id) it is sent to that conversation as a message, whose answer comes back as with conversation_send. `release` names the release it goes out in; `compact` is as with conversation_send.",
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string' }, details: { type: 'string' }, for: { type: 'string' }, release: { type: 'string' }, compact: { type: 'string' } },
        required: ['title']
      },
      call: async (args, context) => {
        const self = host.read.requireConversation(context.conversationId);
        if (compactAsked(args.compact) && !standing(self)?.coordinator) return { text: COMPACT_REFUSED, isError: true };
        const task = await this.addTask(self.cwd, { title: args.title, details: args.details, for: args.for, release: args.release, compact: args.compact }, { conversation: self });
        return JSON.stringify(this.show(task));
      }
    });

    host.tool({
      name: 'team_task_update',
      description: 'Updates a task on the board: claim it, mark it done or blocked with a note (when done: what was merged, what was checked, what is left), hand it to another role or conversation, or set its release.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' }, status: { type: 'string', enum: [...STATUSES] }, note: { type: 'string' },
          for: { type: 'string' }, release: { type: 'string' }
        },
        required: ['id']
      },
      call: async (args, context) => {
        const self = host.read.requireConversation(context.conversationId);
        return JSON.stringify(this.show(await this.updateTask(self.cwd, args, { conversation: self })));
      }
    });

    host.method('addTask', (params, context) => this.addTask(String(params.cwd ?? ''), params, { user: context }));
    host.method('updateTask', (params, context) => this.updateTask(String(params.cwd ?? ''), { ...params, id: params.taskId }, { user: context }));
  }

  /// Adds a task, sent to the conversation it is for by whoever added it.
  async addTask(cwd: string, input: Record<string, unknown>, by: { conversation: Conversation } | { user: MethodContext }): Promise<Task> {
    const title = String(input.title ?? '').trim();
    if (!cwd || !title) throw new HostError('invalid', '任务需要项目和标题');
    const assignee = optional(input.for) ? this.#assignee(cwd, String(input.for), 'conversation' in by ? by.conversation : null) : null;
    const time = new Date().toISOString();
    const task: Task = {
      id: randomUUID().slice(0, 8), title, details: String(input.details ?? '').trim(), for: assignee?.id ?? null, status: 'open', owner: null, note: '',
      release: optional(input.release), createdBy: 'conversation' in by ? by.conversation.id : 'user', createdAt: time, updatedAt: time
    };
    this.#save(cwd, [...this.tasks(cwd), task]);
    if (assignee) await this.#handOrUndo(cwd, task, assignee, by, { for: null, owner: null }, compactAsked(input.compact));
    return task;
  }

  /// Changes a task as asked; tells whoever added it when it is done or blocked, and the coordinator
  /// when its release has nothing left to do.
  async updateTask(cwd: string, input: Record<string, unknown>, by: { conversation: Conversation } | { user: MethodContext }): Promise<Task> {
    const tasks = this.tasks(cwd);
    const task = tasks.find(entry => entry.id === input.id);
    if (!task) throw new HostError('not_found', `没有任务 ${String(input.id)}`);
    const self = 'conversation' in by ? by.conversation : null;
    const before = task.status;
    if (STATUSES.has(input.status as TaskStatus)) task.status = input.status as TaskStatus;
    if (task.status === 'claimed' && self) task.owner = self.id;
    if (typeof input.note === 'string') task.note = input.note.trim();
    if (typeof input.release === 'string') task.release = input.release.trim() || null;
    const asked = optional(input.for) ? this.#assignee(cwd, String(input.for), self) : null;
    // Handed again to the one it is for already, it is not sent again.
    const handed = asked && asked.id !== task.for ? asked : null;
    const was = { for: task.for, owner: task.owner };
    if (handed) {
      task.for = handed.id;
      task.owner = null;
    }
    task.updatedAt = new Date().toISOString();
    this.#save(cwd, tasks);
    if (handed) await this.#handOrUndo(cwd, task, handed, by, was);
    if (task.status !== before && (task.status === 'done' || task.status === 'blocked')) await this.#settled(cwd, task, self);
    return task;
  }

  /// Hands the task over; when it could not be sent, the board says again who had it before.
  async #handOrUndo(cwd: string, task: Task, to: Conversation, by: { conversation: Conversation } | { user: MethodContext }, was: Pick<Task, 'for' | 'owner'>, compact: { keep: string | null } | null = null): Promise<void> {
    try {
      await this.#hand(task, to, by, compact);
    } catch (error) {
      const tasks = this.tasks(cwd);
      const kept = tasks.find(entry => entry.id === task.id);
      if (kept && kept.for === to.id) {
        Object.assign(kept, was, { updatedAt: new Date().toISOString() });
        Object.assign(task, was);
        this.#save(cwd, tasks);
      }
      throw error;
    }
  }

  async #hand(task: Task, to: Conversation, by: { conversation: Conversation } | { user: MethodContext }, compact: { keep: string | null } | null = null): Promise<void> {
    const text = `任务 ${task.id}：${task.title}${task.details ? `\n\n${task.details}` : ''}${task.release ? `\n\n属于版本：${task.release}` : ''}`;
    if ('conversation' in by) {
      // Compacted first only within the coordinator's own project.
      if (to.id !== by.conversation.id) await this.#messaging.send(by.conversation, to, text, compact && to.cwd === by.conversation.cwd ? { compact } : {});
      return;
    }
    // On the user's behalf, in words the board wrote: shown as from the board, not as typed.
    const user = by.user.user;
    await this.#host.send({ requestId: `relay:task:${randomUUID()}`, conversationId: to.id, asUser: user.kind === 'user' ? { ...user, via: 'relay' } : user, text });
  }

  async #settled(cwd: string, task: Task, self: Conversation | null): Promise<void> {
    const host = this.#host;
    const state = `任务 ${task.id}「${task.title}」${STATUS_NAMES[task.status]}${task.note ? `：${task.note}` : '。'}`;
    const creator = task.createdBy === 'user' ? null : host.read.conversation(task.createdBy);
    // One the creator's message is waiting on gets its answer when that turn ends.
    const answering = self ? this.#messaging.waiting(self.id).some(ask => !ask.machine && ask.from === task.createdBy) : false;
    if (task.createdBy === 'user') host.notify({ title: state, ...(self ? { conversationId: self.id } : {}) });
    else if (creator && !creator.deletedAt && self && creator.id !== self.id && !answering) await this.#messaging.send(self, creator, state, { kind: 'notice' });
    if (task.status !== 'done' || !task.release) return;
    const release = this.tasks(cwd).filter(entry => entry.release === task.release);
    if (release.some(entry => entry.status !== 'done')) return;
    const coordinator = this.#team.members(cwd).find(entry => standing(entry)?.coordinator);
    if (!coordinator || coordinator.id === self?.id) return;
    const text = `版本 ${task.release} 的 ${release.length} 个任务都已完成：${release.map(entry => entry.title).join('、')}。可以汇总发版。`;
    if (self) await this.#messaging.send(self, coordinator, text, { kind: 'notice' });
    else await host.send({ requestId: `relay:release:${randomUUID()}`, conversationId: coordinator.id, text });
  }

  /// The conversation a task is for: one whose role is the name, else one by its name or id.
  #assignee(cwd: string, wanted: string, near: Conversation | null): Conversation {
    const name = wanted.trim().toLowerCase();
    const byRole = this.#team.members(cwd).filter(entry => standing(entry)?.role.toLowerCase() === name);
    if (byRole.length === 1) return byRole[0]!;
    const found = find(this.#host, this.#names, near?.cwd ?? cwd, wanted);
    if ('error' in found) throw new HostError('not_found', found.error);
    return found.conversation;
  }

  #save(cwd: string, tasks: Task[]): void {
    this.#host.state.set('board', tasks, project(cwd));
    this.#team.changed(cwd);
  }

  shown(cwd: string) {
    return { tasks: this.tasks(cwd).map(task => this.show(task)), release: this.#team.releaseEntry(cwd) };
  }

  /// A task with the names of the conversations it names, as agents read it.
  show(task: Task) {
    const title = (id: string | null) => (id ? this.#host.read.conversation(id)?.title ?? null : null);
    return { ...task, forTitle: title(task.for), ownerTitle: title(task.owner), createdByTitle: task.createdBy === 'user' ? 'user' : title(task.createdBy) };
  }
}
