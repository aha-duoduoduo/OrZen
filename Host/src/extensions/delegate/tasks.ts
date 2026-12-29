import { randomUUID } from 'node:crypto';
import type { HostApi, ItemDisplay } from '../../contracts/extensions.ts';
import type { Conversation, Sender, Turn } from '../../contracts/records.ts';
import { HostError } from '../../contracts/errors.ts';
import { finalAnswer, inheritedPermission } from '../shared/conversations.ts';
import { addWorktree, deleteBranch, removeWorktree, type Worktree } from '../shared/worktree.ts';

const RESULT_LIMIT = 30_000;

export interface TaskData {
  title: string;
  worktree?: Worktree;
  startedBy?: 'agent' | 'user';
  report?: 'item' | 'turn';
  held?: boolean;
  quietTurn?: string;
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

export function taskTitle(conversation: Conversation): string {
  return taskData(conversation).title ?? conversation.title;
}

export async function start(
  host: HostApi, parent: Conversation, input: TaskInput, sender: { asAgent?: string; asUser?: Sender },
  handOut: <T>(send: () => Promise<T>) => Promise<T> = send => send()
): Promise<{ child: Conversation; turnId: string; worktree: TaskData['worktree'] }> {
  const named = input.title?.trim();
  const title = named || promptTitle(input.prompt);
  const worktree = input.worktree ? await addWorktree(parent.cwd) : undefined;
  const sent = await handOut(() => host.send({
    requestId: `delegate:${randomUUID()}`, ...sender, text: input.prompt, meta: { title },
    create: {
      agent: input.agent, kind: worktree ? 'project' : parent.kind, cwd: worktree?.path ?? parent.cwd, parentId: parent.id, role: 'subagent',
      model: input.model, effort: input.effort, permissionMode: inheritedPermission(parent, input.agent)
    }
  })).catch(async (error: unknown) => {
    if (worktree) {
      await removeWorktree(worktree, { force: true }).catch(() => undefined);
      await deleteBranch(worktree, { force: true }).catch(() => undefined);
    }
    throw error;
  });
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

export function titleTasks(host: HostApi): void {
  for (const conversation of host.read.conversations({ includeArchived: true })) {
    const { title } = taskData(conversation);
    if (!isTask(conversation) || conversation.titleSource !== 'auto' || !title || title === conversation.title) continue;
    const prompt = host.read.itemsAfter(conversation.id, -1, 1)[0]?.data.text;
    if (typeof prompt === 'string' && title === promptTitle(prompt)) continue;
    host.setTitle(conversation.id, title);
  }
}

function promptTitle(prompt: string): string {
  return prompt.split('\n')[0]!.slice(0, 60);
}

export async function cleanup(host: HostApi, child: Conversation): Promise<NonNullable<TaskData['worktree']>> {
  const data = taskData(child);
  if (!data.worktree) throw new HostError('invalid', '这个任务没有 worktree');
  if (stillWorking(child)) throw new HostError('busy', '任务还在运行');
  await removeWorktree(data.worktree, { force: true });
  const { worktree: _removed, ...rest } = data;
  host.setConversationData(child.id, rest);
  return data.worktree;
}

export function descendants(host: HostApi, root: Conversation): Conversation[] {
  return host.read.children(root.id).flatMap(child => [child, ...descendants(host, child)]);
}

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

export function stillWorking(conversation: Conversation): boolean {
  return conversation.status !== 'idle' || conversation.continues === 'background';
}

export function taskStatus(conversation: Conversation): Conversation['status'] {
  return stillWorking(conversation) ? 'running' : conversation.status;
}

export function lastStatus(child: Conversation, turn: Turn | null): Turn['status'] | null {
  return turn && taskData(child).stoppedTurn === turn.id ? 'interrupted' : turn?.status ?? null;
}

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

function taskDisplay(title: string, child: Conversation, status: 'running' | 'done' | 'failed', detail: string): ItemDisplay {
  return {
    title: `子代理：${title}`, text: [child.agent, child.model].filter(Boolean).join(' · '), status, detail,
    actions: status === 'running' ? [{ label: '停止', method: 'turn.interrupt', params: { conversationId: child.id } }] : []
  };
}

export function report(host: HostApi, child: string, turn: Turn): string {
  const result = answerOf(host, turn.id);
  const status = turn.status === 'completed' ? 'finished' : `ended as ${turn.status}${turn.failure ? ` (${turn.failure.message})` : ''}`;
  return `The task in conversation ${child} ${status}.\n\n${result.length > RESULT_LIMIT ? `${result.slice(0, RESULT_LIMIT)}…` : result}`;
}

function answerOf(host: HostApi, turnId: string): string {
  return finalAnswer(host, turnId) || '(no answer)';
}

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

export function lastStarted(host: HostApi, conversationId: string): Turn | null {
  return byStart(host.read.conversationTurns(conversationId)).findLast(turn => turn.status !== 'queued' && turn.status !== 'cancelled') ?? null;
}

/// As they ran: one that waited in the queue may have run after a later one. Those still to run come last.
export function byStart(turns: Turn[]): Turn[] {
  return [...turns].sort((one, other) => (one.startedAt ?? '9').localeCompare(other.startedAt ?? '9'));
}
