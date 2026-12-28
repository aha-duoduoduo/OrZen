import { stat } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import { sessionAgent, type AgentDriver } from '../contracts/agents.ts';
import type { ConversationExport, Log } from '../contracts/extensions.ts';
import type { AttachmentRef, Conversation, Thread } from '../contracts/records.ts';
import { errorText, HostError } from '../contracts/errors.ts';
import type { Store } from '../store/store.ts';
import { worktreeRepository } from './repository.ts';
import type { HostEventEmitter } from './service.ts';
import * as transitions from './transitions/index.ts';

export interface MoveResult {
  conversation: Conversation;
  failed: string[];
}

export interface PlacesDependencies {
  store: Store;
  agents: Map<string, AgentDriver>;
  deleting: DeletingSessions;
  log: Log;
  events: HostEventEmitter;
  chatRoot: string;
  lock<T>(conversationId: string, body: () => Promise<T>): Promise<T>;
  release(ids: string[]): Promise<void>;
  busy(id: string): boolean;
  dropAsks(ids: string[]): void;
  leaving(ids: string[]): void;
}

export class ConversationPlaces {
  #deps: PlacesDependencies;
  #leaving = new Map<string, { ids: string[]; size: number }>();

  constructor(dependencies: PlacesDependencies) {
    this.#deps = dependencies;
  }

  async delete(conversationId: string): Promise<void> {
    await this.#lockFamily(conversationId, () => this.#remove(conversationId));
  }

  async #remove(conversationId: string): Promise<void> {
    const { store, events } = this.#deps;
    if (!store.conversation(conversationId)) throw new HostError('not_found', '对话不存在');
    const ids = this.#family(conversationId);
    await this.#deps.release(ids);
    this.#deps.leaving(ids);
    const threads = ids.flatMap(id => store.conversationThreads(id));
    const cwds = new Map(ids.map(id => [id, store.conversation(id)!.cwd]));
    this.#deps.dropAsks(ids);
    for (const deleted of store.write(tx => transitions.deleteConversations(tx, ids))) events.emit('conversationDeleted', deleted);
    await forgetSessions(this.#deps, threads, thread => cwds.get(thread.conversationId) ?? '');
  }

  async move(conversationId: string, cwd: string, expectedCwd?: string): Promise<MoveResult> {
    const { store, events, log } = this.#deps;
    if (!isAbsolute(cwd)) throw new HostError('invalid', '需要文件夹的完整路径');
    const target = resolve(cwd);
    if (!(await stat(target).then(info => info.isDirectory(), () => false))) throw new HostError('not_found', '这个文件夹不存在');
    return this.#lockFamily(conversationId, async () => {
      const conversation = store.conversation(conversationId);
      if (!conversation) throw new HostError('not_found', '对话不存在');
      if (conversation.parentId) throw new HostError('invalid', '子代理随上层对话移动');
      if (expectedCwd !== undefined && (conversation.deletedAt || conversation.cwd !== expectedCwd)) {
        throw new HostError('conflict', '对话的位置已变化，请重新查看');
      }
      if (conversation.cwd === target) return { conversation, failed: [] };
      const ids = this.#family(conversationId).filter(id => store.conversation(id)?.cwd === conversation.cwd);
      await this.#deps.release(ids);
      const threads = ids.flatMap(id => store.conversationThreads(id));
      const { renamed, failed } = await moveSessions(this.#deps, threads, conversation.cwd, target);
      if (failed.length) throw new HostError('conflict', `${failed.join('、')}，对话留在原来的文件夹`);
      const kind = this.#inChatRoot(target) ? 'chat' : 'project';
      const project = kind === 'project' ? await worktreeRepository(target) : null;
      const moved = store.write(tx => {
        for (const [threadId, nativeId] of renamed) transitions.movedThread(tx, threadId, nativeId);
        return ids.map(id => transitions.moveConversation(tx, id, target, kind, project))[0]!;
      });
      log('conversation.moved', { conversationId, from: conversation.cwd, to: target, failed });
      events.emit('conversationMoved', moved, conversation);
      return { conversation: moved, failed };
    });
  }

  async deleteProject(cwd: string): Promise<{ deleted: number }> {
    const target = resolve(cwd);
    if (this.#inChatRoot(target) || target === resolve(this.#deps.chatRoot)) throw new HostError('invalid', '聊天不是项目');
    const conversations = this.#deps.store.conversationsIn(target);
    if (conversations.some(conversation => this.#family(conversation.id).some(id => this.#deps.busy(id)))) {
      throw new HostError('busy', '项目里有对话正在运行，请先停止');
    }
    for (const conversation of conversations) await this.delete(conversation.id);
    return { deleted: conversations.length };
  }

  /// A top conversation with everything under it, to go to another machine. Nothing of it may be
  /// under way, and what extensions keep for it here (scheduled tasks, a team) cannot go along.
  /// From then on until `settleExport`, messages to any of it are refused (`leaving`): what came in
  /// would stay behind, and go when the conversation is deleted here.
  async export(conversationId: string): Promise<ConversationExport> {
    return this.#deps.lock(conversationId, async () => {
      const { store } = this.#deps;
      const top = store.conversation(conversationId);
      if (!top) throw new HostError('not_found', '对话不存在');
      if (top.parentId) throw new HostError('invalid', '子代理随上层对话移动');
      if (this.#leaving.has(conversationId)) throw new HostError('busy', '这个对话正在移动');
      const family = this.#family(conversationId).map(id => store.conversation(id)!);
      for (const entry of family) {
        if (this.#deps.busy(entry.id) || entry.status !== 'idle') throw new HostError('busy', '对话或它的子代理正在运行，请先停止');
        if (entry.continues) throw new HostError('busy', '对话还有在后台进行的工作');
        if (store.openTurns(entry.id).length) throw new HostError('busy', '对话里有排队的消息');
        if (store.openTasks(entry.id).length) throw new HostError('invalid', '对话有定时的消息或任务，它们留在这台主机上，不能移到别的主机');
      }
      const turns = family.flatMap(entry => store.conversationTurns(entry.id));
      const items = family.flatMap(entry => store.conversationItems(entry.id));
      this.#leaving.set(conversationId, { ids: family.map(entry => entry.id), size: turns.length + items.length });
      return { conversations: family, turns, items, attachments: referredAttachments(store, [turns, items]) };
    });
  }

  /// Ends an export: `moved`, the other machine has it, so it is deleted here, in the same turn of
  /// the lock as the check that nothing came in since; otherwise it takes messages again.
  async settleExport(conversationId: string, moved: boolean): Promise<void> {
    const held = this.#leaving.get(conversationId);
    if (!held) return;
    try {
      if (!moved) return;
      await this.#lockFamily(conversationId, async () => {
        const { store } = this.#deps;
        const size = held.ids.reduce((sum, id) => sum + store.conversationTurns(id).length + store.conversationItems(id).length, 0);
        if (size !== held.size) throw new HostError('conflict', '移动期间这个对话有了新内容，这台主机上的对话保留着');
        await this.#remove(conversationId);
      });
    } finally {
      this.#leaving.delete(conversationId);
    }
  }

  leaving(conversationId: string): boolean {
    for (const held of this.#leaving.values()) if (held.ids.includes(conversationId)) return true;
    return false;
  }

  async receive(exported: ConversationExport, place: Omit<transitions.ReceivedPlace, 'kind' | 'project'>): Promise<Conversation> {
    const { store, agents } = this.#deps;
    const top = exported.conversations[0];
    if (!top) throw new HostError('invalid', '没有对话');
    if (!agents.has(place.agent)) throw new HostError('not_found', `这台主机没有 ${place.agent}`);
    if (!isAbsolute(place.cwd) || !(await stat(place.cwd).then(info => info.isDirectory(), () => false))) throw new HostError('not_found', '这个文件夹不存在');
    if (store.conversation(top.id)) throw new HostError('invalid', '这台主机上已经有这个对话');
    const cwd = resolve(place.cwd);
    const kind = this.#inChatRoot(cwd) ? 'chat' : 'project';
    const project = kind === 'project' ? await worktreeRepository(cwd) : null;
    const received = store.write(tx => transitions.receiveConversations(tx, exported, { ...place, cwd, kind, project }));
    this.#deps.log('conversation.received', { conversationId: received.id, from: place.from.name, conversations: exported.conversations.length });
    return received;
  }

  /// Runs `body` holding the locks of the conversation and of every one under it, the one above
  /// first, so nothing changes any of them meanwhile.
  #lockFamily<T>(conversationId: string, body: () => Promise<T>): Promise<T> {
    const ids = this.#family(conversationId);
    const hold = (index: number): Promise<T> => index === ids.length ? body() : this.#deps.lock(ids[index]!, () => hold(index + 1));
    return hold(0);
  }

  #family(conversationId: string): string[] {
    const ids = [conversationId];
    for (let index = 0; index < ids.length; index += 1) ids.push(...this.#deps.store.children(ids[index]!).map(child => child.id));
    return ids;
  }

  #inChatRoot(cwd: string): boolean {
    return resolve(cwd).startsWith(resolve(this.#deps.chatRoot) + sep);
  }
}

/// The native sessions being deleted: an agent may take a while to, in which none may be imported.
/// How often each was since the Host started tells an import that began before that it is gone.
export class DeletingSessions {
  #keys = new Set<string>();
  #times = new Map<string, number>();

  has(agent: string, nativeId: string): boolean {
    return this.#keys.has(`${agent}|${nativeId}`);
  }

  times(agent: string, nativeId: string): number {
    return this.#times.get(`${agent}|${nativeId}`) ?? 0;
  }

  /// From this call on, until `body` ends.
  async during(threads: Thread[], body: () => Promise<void>): Promise<void> {
    const keys = threads.map(thread => `${thread.agent}|${thread.nativeId}`);
    for (const key of keys) {
      this.#keys.add(key);
      this.#times.set(key, (this.#times.get(key) ?? 0) + 1);
    }
    try {
      await body();
    } finally {
      for (const key of keys) this.#keys.delete(key);
    }
  }
}

export interface SessionDependencies {
  store: Store;
  agents: Map<string, AgentDriver>;
  log: Log;
}

function referredAttachments(store: Store, records: unknown[]): AttachmentRef[] {
  const found = new Map<string, AttachmentRef>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== 'object') return;
    const entry = value as Record<string, unknown>;
    if (typeof entry.id === 'string' && typeof entry.mimeType === 'string' && !found.has(entry.id)) {
      const attachment = store.attachment(entry.id);
      if (attachment) found.set(attachment.id, { id: attachment.id, name: attachment.name, mimeType: attachment.mimeType, size: attachment.size });
    }
    for (const child of Object.values(entry)) visit(child);
  };
  visit(records);
  return [...found.values()];
}

function distinct(threads: Thread[]): Thread[] {
  const seen = new Set<string>();
  return threads.filter(thread => {
    if (!thread.nativeId) return false;
    const key = `${thread.agent}|${thread.nativeId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/// Deletes the agents' records of these native sessions, their conversations being gone, unless a
/// conversation still holds one; the newest first, as a branch may lean on the session it came
/// from. What an agent cannot delete stays, and is logged.
async function forgetSessions(
  { store, agents, deleting, log }: SessionDependencies & { deleting: DeletingSessions }, threads: Thread[], cwd: (thread: Thread) => string
): Promise<void> {
  const free = distinct([...threads].sort((a, b) => b.id.localeCompare(a.id))).filter(thread => !store.holdsNativeSession(thread.agent, thread.nativeId!));
  await deleting.during(free, async () => {
    for (const thread of free) {
      const nativeId = thread.nativeId!;
      const found = agents.get(thread.agent);
      if (!found) continue;
      try {
        const driver = await sessionAgent(found, thread.state, nativeId);
        if (!driver.deleteSession) continue;
        const kept = await driver.deleteSession(nativeId, cwd(thread));
        log(kept === 'kept' ? 'session.delete.skipped' : 'session.deleted', { agent: thread.agent, nativeId });
      } catch (error) {
        log('session.delete.failed', { agent: thread.agent, nativeId, error: errorText(error) });
      }
    }
  });
}

/// Moves the agents' records of these sessions with their conversation. When one cannot be moved,
/// as when the folder it goes to has a copy of it already, those moved are moved back, and what
/// failed is said: the conversation stays where its sessions are.
async function moveSessions(
  { agents, log }: SessionDependencies, threads: Thread[], from: string, to: string
): Promise<{ renamed: Map<string, string>; failed: string[] }> {
  const renamed = new Map<string, string>();
  const failed: string[] = [];
  const moved: { driver: AgentDriver; nativeId: string; now: string }[] = [];
  for (const thread of distinct(threads)) {
    const nativeId = thread.nativeId!;
    const found = agents.get(thread.agent);
    if (!found) continue;
    try {
      const driver = await sessionAgent(found, thread.state, nativeId);
      if (!driver.moveSession) continue;
      const now = await driver.moveSession(nativeId, from, to);
      moved.push({ driver, nativeId, now });
      if (now === nativeId) continue;
      for (const same of threads) if (same.nativeId === nativeId && same.agent === thread.agent) renamed.set(same.id, now);
    } catch (error) {
      failed.push(`${found.name} 的会话没能移过去：${errorText(error)}`);
      log('session.move.failed', { agent: thread.agent, nativeId, error: errorText(error) });
      break;
    }
  }
  if (failed.length) {
    // One moved as a copy (Codex) leaves the original where it was: the copy goes.
    for (const { driver, nativeId, now } of moved.reverse()) {
      const back = now === nativeId ? driver.moveSession!(now, to, from) : driver.deleteSession?.(now, to);
      await Promise.resolve(back).catch(error => log('session.move.back.failed', { agent: driver.id, nativeId, error: errorText(error) }));
    }
  }
  return { renamed, failed };
}
