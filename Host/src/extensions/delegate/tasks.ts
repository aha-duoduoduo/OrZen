import { randomUUID } from 'node:crypto';
import type { HostApi, ItemDisplay } from '../../contracts/extensions.ts';
import type { Conversation, Sender, Turn } from '../../contracts/records.ts';
import { HostError } from '../../contracts/errors.ts';
import { finalAnswer, inheritedPermission } from '../shared/conversations.ts';
import { addWorktree, deleteBranch, removeWorktree, type Worktree } from '../shared/worktree.ts';

const RESULT_LIMIT = 30_000;

/// What the extension keeps on a task's conversation.
export interface TaskData {
  title: string;
  /// A task with a worktree works on its own branch in its own folder.
  worktree?: Worktree;
  /// Who handed it out: the parent's agent, or the user from an app.
  startedBy?: 'agent' | 'user';
  /// For a task the user started: send each result to the parent's agent as well.
  report?: 'item' | 'turn';
  /// Its last turn ended with a command left in the background: its answer is still to come.
  held?: boolean;
  /// The turn its parent's agent was told had gone quiet, so it is told once.
  quietTurn?: string;
  /// The completed turn whose background work was stopped, so the task reads as stopped.
  stoppedTurn?: string;
}

export interface TaskNode {
  conversationId: string;
  parentId: string | null;
  title: string;
  role: string | null;
  agent: string;
  model: string | null;
  status: Conversation['status'];
  lastTurn: Turn['status'] | null;
  startedBy: 'agent' | 'user' | null;
  result: string;
  worktree: TaskData['worktree'] | null;
  pendingRequests: number;
}

export interface TaskInput {
  prompt: string;
  title: string | null;
  agent: string;
  model: string | null;
  effort: string | null;
  worktree: boolean;
  startedBy: 'agent' | 'user';
  report?: 'item' | 'turn';
}

export function taskData(conversation: Conversation | null): TaskData {
  return (conversation?.ext.delegate ?? {}) as TaskData;
}

/// The name it was handed out under, or its conversation's for one no task started.
export function taskTitle(conversation: Conversation): string {
  return taskData(conversation).title ?? conversation.title;
}

/// A task as a child conversation of `parent`, with the item the parent keeps for it.
export async function start(
  host: HostApi, parent: Conversation, input: TaskInput, sender: { asAgent?: string; asUser?: Sender }
): Promise<{ child: Conversation; turnId: string; worktree: TaskData['worktree'] }> {
  const named = input.title?.trim();
  const title = named || promptTitle(input.prompt);
  const worktree = input.worktree ? await addWorktree(parent.cwd) : undefined;
  const sent = await host.send({
    requestId: `delegate:${randomUUID()}`, ...sender, text: input.prompt, meta: { title },
    create: {
      agent: input.agent, kind: worktree ? 'project' : parent.kind, cwd: worktree?.path ?? parent.cwd, parentId: parent.id, role: 'subagent',
      model: input.model, effort: input.effort, permissionMode: inheritedPermission(parent, input.agent)
    }
  }).catch(async (error: unknown) => {
    // Nothing was made in it: the worktree and its branch go again.
    if (worktree) {
      await removeWorktree(worktree, { force: true }).catch(() => undefined);
      await deleteBranch(worktree, { force: true }).catch(() => undefined);
    }
    throw error;
  });
  // The name it was handed out under titles its conversation; with none it keeps the prompt's
  // first line the Host gave it.
  if (named) host.setTitle(sent.conversationId, named);
  const child = host.read.requireConversation(sent.conversationId);
  host.setConversationData(child.id, {
    title, startedBy: input.startedBy, ...(input.report ? { report: input.report } : {}), ...(worktree ? { worktree } : {})
  } satisfies TaskData);
  host.putItem({
    conversationId: parent.id, key: child.id, kind: 'x.delegate.task', status: 'running', turnId: runningTurn(host, parent.id),
    data: {
      conversationId: child.id, title, agent: child.agent, model: child.model, prompt: input.prompt.slice(0, 2_000),
      startedBy: input.startedBy, ...(worktree ? { worktree } : {}),
      display: taskDisplay(title, child, 'running', input.prompt)
    }
  });
  return { child, turnId: sent.turnId, worktree };
}

/// Tasks handed out before their name titled their conversation take it now. Only a title cut from
/// the prompt changes, once: one someone set stays, and so does the prompt's first line a task with
/// no name goes by.
export function titleTasks(host: HostApi): void {
  for (const conversation of host.read.conversations({ includeArchived: true })) {
    const { title } = taskData(conversation);
    if (!isTask(conversation) || conversation.titleSource !== 'auto' || !title || title === conversation.title) continue;
    const prompt = host.read.itemsAfter(conversation.id, -1, 1)[0]?.data.text;
    if (typeof prompt === 'string' && title === promptTitle(prompt)) continue;
    host.setTitle(conversation.id, title);
  }
}

/// What a task with no name goes by: its prompt's first line.
function promptTitle(prompt: string): string {
  return prompt.split('\n')[0]!.slice(0, 60);
}

/// Removes a finished task's worktree; its branch stays.
export async function cleanup(host: HostApi, child: Conversation): Promise<NonNullable<TaskData['worktree']>> {
  const data = taskData(child);
  if (!data.worktree) throw new HostError('invalid', '这个任务没有 worktree');
  if (stillWorking(child)) throw new HostError('busy', '任务还在运行');
  await removeWorktree(data.worktree, { force: true });
  const { worktree: _removed, ...rest } = data;
  host.setConversationData(child.id, rest);
  return data.worktree;
}

/// Every conversation under `root`, subagents and team members at every level, parents before
/// children.
export function descendants(host: HostApi, root: Conversation): Conversation[] {
  return host.read.children(root.id).flatMap(child => [child, ...descendants(host, child)]);
}

/// Everything under a conversation, as the apps show it.
export function tree(host: HostApi, root: Conversation): TaskNode[] {
  return descendants(host, root).map(child => {
    const data = taskData(child);
    const last = host.read.latestTurn(child.id);
    return {
      conversationId: child.id, parentId: child.parentId, title: taskTitle(child),
      role: child.origin.kind === 'extension' ? child.origin.role ?? null : null,
      agent: child.agent, model: child.model, status: taskStatus(child), lastTurn: lastStatus(child, last),
      startedBy: data.startedBy ?? (isTask(child) ? 'agent' : null),
      result: last ? answerOf(host, last.id).slice(0, 500) : '',
      worktree: data.worktree ?? null, pendingRequests: host.read.pendingRequests(child.id).length
    };
  });
}

export function isTask(conversation: Conversation): boolean {
  return conversation.origin.kind === 'extension' && conversation.origin.name === 'delegate';
}

/// Its turn ended but something it ran goes on, which counts as the task running.
export function stillWorking(conversation: Conversation): boolean {
  return conversation.status !== 'idle' || conversation.continues === 'background';
}

/// Its status, running while what it ran goes on.
export function taskStatus(conversation: Conversation): Conversation['status'] {
  return stillWorking(conversation) ? 'running' : conversation.status;
}

/// How its last turn reads: a completed one whose background work was stopped was stopped.
export function lastStatus(child: Conversation, turn: Turn | null): Turn['status'] | null {
  return turn && taskData(child).stoppedTurn === turn.id ? 'interrupted' : turn?.status ?? null;
}

/// A task's turn that ended shows on the item its parent keeps for it. `running`: it left a command
/// in the background, so the task still shows as running.
export function record(host: HostApi, child: Conversation, turn: Turn, status: Turn['status'] | 'running' = turn.status): void {
  if (!child.parentId || !host.read.conversation(child.parentId)) return;
  const result = answerOf(host, turn.id).slice(0, 2_000);
  const title = taskTitle(child);
  const running = status === 'running';
  host.putItem({
    conversationId: child.parentId, key: child.id, kind: 'x.delegate.task',
    status: running ? 'running' : status === 'completed' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed',
    data: running
      ? { result, display: taskDisplay(title, child, 'running', result) }
      : { result, failure: turn.failure, display: taskDisplay(title, child, status === 'completed' ? 'done' : 'failed', turn.failure?.message ?? result) }
  });
}

/// How an app that has no panel for subagents shows a task.
function taskDisplay(title: string, child: Conversation, status: 'running' | 'done' | 'failed', detail: string): ItemDisplay {
  return {
    title: `子代理：${title}`, text: [child.agent, child.model].filter(Boolean).join(' · '), status, detail,
    actions: status === 'running' ? [{ label: '停止', method: 'turn.interrupt', params: { conversationId: child.id } }] : []
  };
}

/// What the parent's agent is told of a task's turn.
export function report(host: HostApi, child: string, turn: Turn): string {
  const result = answerOf(host, turn.id);
  const status = turn.status === 'completed' ? 'finished' : `ended as ${turn.status}${turn.failure ? ` (${turn.failure.message})` : ''}`;
  return `The task in conversation ${child} ${status}.\n\n${result.length > RESULT_LIMIT ? `${result.slice(0, RESULT_LIMIT)}…` : result}`;
}

function answerOf(host: HostApi, turnId: string): string {
  return finalAnswer(host, turnId) || '(no answer)';
}

/// A task this conversation delegated, or an `invalid` error for its agent.
export function ownChild(host: HostApi, parentId: string, childId: unknown): Conversation {
  const child = typeof childId === 'string' ? host.read.conversation(childId) : null;
  if (!child || child.parentId !== parentId || !isTask(child)) throw new HostError('invalid', '这不是本对话委派的任务');
  return child;
}

/// How many conversations this one is nested under, whoever started them: a team member or a side
/// question counts as a level too, so tasks and teams cannot take turns to go deeper.
export function depth(host: HostApi, conversation: Conversation): number {
  let level = 0;
  for (let current: Conversation | null = conversation; current?.parentId; level += 1) current = host.read.conversation(current.parentId);
  return level;
}

function runningTurn(host: HostApi, conversationId: string): string | null {
  return host.read.runningTurn(conversationId)?.id ?? null;
}

/// The last turn that began: not one still queued, nor one cancelled before it began.
export function lastStarted(host: HostApi, conversationId: string): Turn | null {
  return host.read.conversationTurns(conversationId).filter(turn => turn.status !== 'queued' && turn.status !== 'cancelled').at(-1) ?? null;
}
