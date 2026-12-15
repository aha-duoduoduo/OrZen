import { stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import type { Attachment, AttachmentRef } from '../contracts/records.ts';
import type { AgentDriver, NativeHistory } from '../contracts/agents.ts';
import type { Log } from '../contracts/extensions.ts';
import type { Conversation, Origin, Sender, Thread, Turn } from '../contracts/records.ts';
import type { Store } from '../store/store.ts';
import { worktreeRepository } from './repository.ts';
import type { HostEventEmitter } from './service.ts';
import * as transitions from './transitions/index.ts';
import type { BranchedThread } from './transitions/index.ts';
import { errorText, HostError } from '../contracts/errors.ts';

// Rewinding, forking and importing: conversations made from turns that already ran, with each
// agent's native session branched to match.

export interface BranchingDependencies {
  store: Store;
  agents: Map<string, AgentDriver>;
  log: Log;
  events: HostEventEmitter;
  chatRoot: string;
  /// The mode the agent's new conversations start in, which an imported one starts in too.
  defaultPermission?: (agent: string) => string | null;
  attachments: { keepBytes(conversationId: string | null, name: string, mimeType: string, bytes: Uint8Array): Promise<Attachment>; remove(id: string): Promise<void> };
}

export class ConversationBranches {
  #deps: BranchingDependencies;

  constructor(dependencies: BranchingDependencies) {
    this.#deps = dependencies;
  }

  /// Reverts `target` and the turns after it, and branches each agent's native session at the
  /// last turn kept. The conversation's session must be closed.
  async revert(conversation: Conversation, target: Turn, by: Sender): Promise<Turn[]> {
    const { store } = this.#deps;
    const kept = transitions.effectiveTurns(store.conversationTurns(conversation.id)).filter(turn => turn.position < target.position);
    const threads = await branchThreads(this.#deps, kept, conversation, store.latestThreads(conversation.id));
    return store.write(tx => transitions.rewind(tx, conversation.id, target, by, threads));
  }

  /// A new conversation with this one's history up to and including a turn; this one stays as it is.
  async fork(conversationId: string, throughTurnId: string, title?: string): Promise<Conversation> {
    const { source, through, kept } = this.#forkable(conversationId, throughTurnId);
    const threads = await branchThreads(this.#deps, kept, source, null);
    const fork = this.#deps.store.write(tx => {
      const fork = transitions.forkConversation(tx, source, through, transitions.titleOf(title ?? '') || source.title);
      transitions.attachBranches(tx, fork.id, threads);
      return fork;
    });
    this.#deps.events.emit('conversationForked', fork, source);
    return fork;
  }

  /// The same as a child of the conversation, there at once: `branch` then gives it its native
  /// sessions, before its first turn runs (Antigravity takes 2 seconds, Pi half of one).
  forkChild(conversationId: string, throughTurnId: string, origin: Origin): { fork: Conversation; branch: () => Promise<void> } {
    const { store, events } = this.#deps;
    const { source, through, kept } = this.#forkable(conversationId, throughTurnId);
    const fork = store.write(tx => transitions.forkConversation(tx, source, through, source.title, origin));
    events.emit('conversationForked', fork, source);
    return {
      fork,
      branch: async () => {
        const threads = await branchThreads(this.#deps, kept, { id: fork.id, cwd: source.cwd }, null);
        store.write(tx => transitions.attachBranches(tx, fork.id, threads));
      }
    };
  }

  #forkable(conversationId: string, throughTurnId: string): { source: Conversation; through: Turn; kept: Turn[] } {
    const { store } = this.#deps;
    const source = store.conversation(conversationId);
    if (!source) throw new HostError('not_found', '对话不存在');
    const through = store.turn(throughTurnId);
    if (!through || through.conversationId !== conversationId) throw new HostError('not_found', '轮次不存在');
    const kept = transitions.effectiveTurns(store.conversationTurns(conversationId)).filter(turn => turn.position <= through.position);
    if (!kept.some(turn => turn.id === through.id)) throw new HostError('invalid', '只能从已完成且未回退的一轮分支');
    return { source, through, kept };
  }

  /// A native session becomes a conversation that continues it, unless one already holds it.
  /// A session in a `chatRoots` folder, or right in a `chatFolders` one (the home folder, say, and
  /// not the projects in it), comes in as a chat; any other as a project.
  async importSession(agent: string, nativeId: string, chatRoots: string[], cwd?: string, archived = false, chatFolders: string[] = [], repair = false, signal?: AbortSignal, existing = false): Promise<Conversation> {
    const { store, agents, chatRoot, attachments } = this.#deps;
    const driver = agents.get(agent);
    if (!driver) throw new HostError('not_found', `没有 ${agent} 这个 Agent`);
    if (!driver.readSession) throw new HostError('unsupported', `${agent} 不能导入会话`);
    const previous = repair || existing ? store.importedConversation(agent, nativeId) : null;
    if (previous && existing && (!repair || previous.imported?.media)) return previous;
    if (repair && (!driver.historyAttachments || !previous || previous.imported?.media)) throw new HostError('invalid', '这个会话不需要补查附件');
    if (!repair && store.holdsNativeSession(agent, nativeId)) throw new HostError('invalid', '这个会话已经导入');
    if (cwd !== undefined && (!isAbsolute(cwd) || !await stat(cwd).then(info => info.isDirectory(), () => false))) {
      throw new HostError('invalid', '目标文件夹不存在');
    }
    const history = await driver.readSession(nativeId, { cwd, legacyGrouping: repair });
    signal?.throwIfAborted();
    if (cwd !== undefined) history.cwd = cwd;
    const roots = [chatRoot, ...chatRoots].map(root => root.replace(/\/+$/, ''));
    const right = history.cwd ? resolve(history.cwd) : null;
    const kind = roots.some(root => history.cwd.startsWith(`${root}/`)) || chatFolders.some(folder => resolve(folder) === right) ? 'chat' : 'project';
    // One that ran in a git worktree keeps that folder, and is listed under its repository's project.
    const project = kind === 'project' ? await worktreeRepository(history.cwd) : null;
    if (previous && repair) {
      const count = store.conversationTurns(previous.id).filter(turn => turn.imported).length;
      history.turns = history.turns.slice(0, count);
    }
    const staged: AttachmentRef[] = [];
    try {
      const inputs = await importedInputs(history, async (name, mimeType, bytes) => {
        signal?.throwIfAborted();
        const { id, size, name: savedName, mimeType: savedType } = await attachments.keepBytes(null, name, mimeType, bytes);
        const ref = { id, size, name: savedName, mimeType: savedType };
        staged.push(ref);
        return ref;
      });
      signal?.throwIfAborted();
      return store.write(tx => {
        if (previous) return transitions.repairImportedInputs(tx, previous.id, inputs, { source: history.source, named: history.named });
        if (tx.read.holdsNativeSession(agent, nativeId)) throw new HostError('invalid', '这个会话已经导入');
        return transitions.importConversation(tx, agent, history, kind, project, archived, inputs, this.#deps.defaultPermission?.(agent) ?? null, driver.historyAttachments);
      });
    } catch (error) {
      await Promise.allSettled(staged.map(ref => attachments.remove(ref.id)));
      throw error;
    }
  }
}

async function importedInputs(history: NativeHistory, keep: (name: string, mimeType: string, bytes: Uint8Array) => Promise<AttachmentRef>) {
  const inputs = [];
  for (const turn of history.turns) {
    const references: string[] = [];
    const attachments: AttachmentRef[] = [];
    for (const file of turn.attachments ?? []) {
      if (file.bytes !== undefined) attachments.push(await keep(file.name, file.mimeType, file.bytes));
      else references.push(`附件：${file.name}${file.uri && file.uri !== file.name ? `（${file.uri}）` : ''}`);
    }
    inputs.push({
      original: turn.text,
      text: [turn.text, ...references].filter(Boolean).join('\n'), attachments
    });
  }
  return inputs;
}

/// Native sessions for what `kept` leaves: for each agent, a branch of the session that ran its
/// last kept turn, cut there. During a rewind (`current` holds each agent's latest session), a
/// session that already ends there stays, and an agent with no kept turn starts fresh. `next` goes
/// on in them: the conversation rewound, or a fork there already.
async function branchThreads(
  { store, agents, log }: BranchingDependencies, kept: Turn[], next: Pick<Conversation, 'id' | 'cwd'>, current: Thread[] | null
): Promise<BranchedThread[]> {
  const lastByAgent = new Map<string, Turn>();
  for (const turn of kept) if (turn.agent && turn.threadId) lastByAgent.set(turn.agent, turn);
  const latestByAgent = new Map<string, Thread>();
  for (const thread of current ?? []) {
    const known = latestByAgent.get(thread.agent);
    if (!known || thread.id > known.id) latestByAgent.set(thread.agent, thread);
  }
  const branches: BranchedThread[] = [];
  for (const [agent, last] of lastByAgent) {
    const source = store.thread(last.threadId!);
    const ran = source ? store.threadTurns(source.id).filter(turn => turn.status !== 'queued' && turn.status !== 'cancelled') : [];
    const keep = ran.findIndex(turn => turn.id === last.id) + 1;
    const latest = latestByAgent.get(agent);
    if (source && latest?.id === source.id && keep === ran.length) continue;
    const fresh = { agent, nativeId: null, model: source?.model ?? null, seenPosition: -1, branchedFrom: null };
    const driver = agents.get(agent);
    if (!source?.nativeId || !driver?.branch || keep === 0) {
      branches.push(fresh);
      continue;
    }
    try {
      const branched = await driver.branch({ nativeId: source.nativeId, conversationId: next.id, cwd: next.cwd, turns: ran, keep });
      const cut = ran[branched.kept - 1];
      branches.push({
        agent, nativeId: branched.nativeId, model: source.model,
        seenPosition: cut ? store.lastItemPosition(cut.id) : -1,
        ...(source.unread && cut ? { unread: source.unread.filter(id => (store.item(id)?.position ?? Infinity) <= store.lastItemPosition(cut.id)) } : {}),
        branchedFrom: cut ? { threadId: source.id, turnId: cut.id } : null
      });
    } catch (error) {
      log('branch.failed', { agent, error: errorText(error) });
      branches.push(fresh);
    }
  }
  for (const [agent, thread] of latestByAgent) {
    if (!lastByAgent.has(agent)) branches.push({ agent: thread.agent, nativeId: null, model: thread.model, seenPosition: -1, branchedFrom: null });
  }
  return branches;
}
