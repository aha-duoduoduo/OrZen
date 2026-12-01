import type { HostApi } from '../../contracts/extensions.ts';
import type { Conversation, Item } from '../../contracts/records.ts';

const TEXT_LIMIT = 300;
const OUTPUT_TAIL = 500;

/// What a parent's agent can see of a task while it runs, to tell work from a task that is stuck.
/// It reads what the Host records, so it says the same of every agent.
export interface TaskState {
  status: Conversation['status'];
  /// A command it left running after its turn ended; its final answer comes after that.
  background: boolean;
  /// Seconds since the running turn began, null when none runs.
  runningFor: number | null;
  /// Seconds since anything new was recorded.
  quietFor: number | null;
  /// Requests waiting for an answer, which hold it up without it being stuck.
  waitingForAnswers: number;
  steps: string[];
}

export function taskState(host: HostApi, conversation: Conversation, now = Date.now()): TaskState {
  const turn = host.read.runningTurn(conversation.id);
  const items = host.read.recentItems(conversation.id, 200);
  const latest = Math.max(...items.map(item => Date.parse(item.updatedAt)), turn?.startedAt ? Date.parse(turn.startedAt) : 0);
  const running = items.filter(item => item.status === 'running' && !item.deleted);
  return {
    status: conversation.status,
    background: conversation.continues === 'background',
    runningFor: turn?.startedAt ? seconds(now - Date.parse(turn.startedAt)) : null,
    quietFor: latest > 0 ? seconds(now - latest) : null,
    waitingForAnswers: host.read.pendingRequests(conversation.id).length,
    steps: running.flatMap(item => {
      const line = step(item);
      return line ? [`${line} (running for ${seconds(now - Date.parse(item.createdAt))}s)`] : [];
    })
  };
}

/// One line of it, for an answer that says a task still runs.
export function stateLine(state: TaskState): string {
  const parts = [
    state.background ? 'A command it left in the background is still running.' : '',
    state.steps.length ? `Running now: ${state.steps.join('; ')}.` : '',
    state.quietFor !== null ? `Nothing new for ${state.quietFor}s.` : ''
  ];
  return parts.filter(Boolean).join(' ');
}

/// The task's latest entries, oldest first, without what carries nothing.
export function recentSteps(host: HostApi, conversationId: string, limit: number): string[] {
  return host.read.recentItems(conversationId, 200).flatMap(item => {
    const line = !item.parentId && !item.deleted ? step(item) : null;
    return line ? [line] : [];
  }).slice(-limit);
}

function step(item: Item): string | null {
  const data = item.data;
  const text = (value: unknown, limit = TEXT_LIMIT) => clip(typeof value === 'string' ? value : '', limit);
  const output = typeof data.output === 'string' && data.output.trim() ? ` → ${tail(data.output)}` : '';
  switch (item.kind) {
    case 'user': return `[message] ${text(data.text)}`;
    case 'assistant': return data.text ? `[answer] ${text(data.text)}` : null;
    case 'command': return `[${item.status}] $ ${text(data.command)}${output}`;
    case 'tool': return `[${item.status}] ${text(data.tool)}${output}`;
    case 'subagent': return `[${item.status}] subagent ${text(data.description ?? data.prompt)}${output}`;
    case 'file_change': return `[${item.status}] changed files`;
    case 'search': return `[${item.status}] read ${text(data.path ?? data.pattern ?? data.tool)}`;
    case 'web': return `[${item.status}] web ${text(data.query ?? data.url)}`;
    case 'notice': return `[notice] ${text(data.text)}`;
    case 'error': return `[failed] ${text(data.message)}`;
    case 'request': return item.status === 'pending' ? '[waiting for an answer]' : null;
    default: return item.status === 'running' ? `[running] ${item.kind}` : null;
  }
}

function clip(text: string, limit: number): string {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

function tail(text: string): string {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length > OUTPUT_TAIL ? `…${line.slice(-OUTPUT_TAIL)}` : line;
}

function seconds(milliseconds: number): number {
  return Math.max(0, Math.round(milliseconds / 1000));
}
