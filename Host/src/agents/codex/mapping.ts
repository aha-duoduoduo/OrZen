import type { AgentEvent, AgentItemEvent } from '../../contracts/agents.ts';
import type { Failure, FailureClass, ItemKind, ItemStatus, ModelUsage, Question } from '../../contracts/records.ts';
import { inlineMedia, withoutInlineData } from '../tools.ts';

type CodexItem = Record<string, any> & { id: string; type: string };

function isCodexItem(value: unknown): value is CodexItem {
  const item = value as Partial<CodexItem> | null;
  return typeof item === 'object' && item !== null && typeof item.id === 'string' && typeof item.type === 'string';
}

/// Codex thread items as Host items. Item IDs carry the thread ID, because a conversation can
/// span several threads. User messages are skipped: the Host records them itself.
export function itemEvent(threadId: string, value: unknown, phase: 'started' | 'completed'): AgentItemEvent | null {
  // What Codex sends or kept: an item without its ID or type is none.
  if (!isCodexItem(value)) return null;
  const item = value;
  const nativeId = `${threadId}:${item.id}`;
  const done = phase === 'completed';
  const text = (kind: ItemKind, data: Record<string, unknown>): AgentItemEvent =>
    ({ type: 'item', nativeId, kind, status: done ? 'completed' : 'running', data });
  switch (item.type) {
    case 'agentMessage': {
      // A question asked without waiting is said by its request instead, which the user answers.
      if (asyncQuestions(item).length) return text('assistant', { text: '' });
      const answerPhase = item.phase === 'final_answer' ? 'final' : item.phase === 'commentary' ? 'commentary' : undefined;
      return text('assistant', { text: String(item.text ?? ''), ...(answerPhase ? { phase: answerPhase } : {}) });
    }
    case 'plan':
      return text('plan', { text: String(item.text ?? '') });
    case 'reasoning':
      return text('reasoning', { text: Array.isArray(item.summary) ? item.summary.map(String).join('\n\n') : '' });
    case 'commandExecution': {
      const readPaths = (Array.isArray(item.commandActions) ? item.commandActions : [])
        .flatMap(action => action.type === 'read' && typeof action.path === 'string' ? [action.path] : []);
      return tool(nativeId, 'command', item.status, done, {
        tool: 'commandExecution', input: { command: item.command, cwd: item.cwd },
        command: item.command, cwd: item.cwd, ...(readPaths.length ? { readPaths } : {}),
        ...(item.aggregatedOutput != null ? { output: String(item.aggregatedOutput) } : {}),
        ...(item.exitCode != null ? { exitCode: item.exitCode } : {})
      });
    }
    case 'fileChange': {
      const changes = (Array.isArray(item.changes) ? item.changes : []) as { path: string; kind?: { type?: string; move_path?: string }; diff?: string }[];
      return tool(nativeId, 'file_change', item.status, done, {
        tool: 'fileChange', input: { paths: changes.map(change => change.path) },
        changes: changes.map(change => ({
          path: change.path,
          kind: change.kind?.move_path ? 'move' : change.kind?.type ?? 'update',
          ...(change.kind?.move_path ? { to: change.kind.move_path } : {}),
          ...(change.diff ? { diff: change.diff } : {})
        }))
      });
    }
    case 'mcpToolCall':
      return withMedia(tool(nativeId, 'tool', item.status, done, {
        tool: `${item.server}/${item.tool}`, server: item.server, name: item.tool, input: item.arguments ?? {},
        ...(item.result != null ? { output: textOf(item.result) } : {}),
        ...(item.error != null ? { output: textOf(item.error) } : {})
      }), item.result);
    case 'dynamicToolCall':
      return withMedia(tool(nativeId, 'tool', item.status, done, {
        tool: String(item.tool), input: item.arguments ?? {},
        ...(item.contentItems != null ? { output: textOf(item.contentItems) } : {})
      }), item.contentItems);
    case 'collabAgentToolCall':
      // Every collaboration call is a step; the app counts only `spawnAgent` as a subagent. The
      // agents it reaches and their last known states follow it, so a later `wait` can tell how
      // an agent started earlier ended. The session adds a spawn's `taskName`.
      return tool(nativeId, 'subagent', item.status, done, {
        tool: String(item.tool ?? 'agent'), input: { prompt: item.prompt, model: item.model },
        ...(item.prompt ? { prompt: String(item.prompt) } : {}), ...(item.model ? { model: String(item.model) } : {}),
        ...(item.reasoningEffort ? { effort: String(item.reasoningEffort) } : {}),
        ...(Array.isArray(item.receiverThreadIds) && item.receiverThreadIds.length ? { receivers: item.receiverThreadIds } : {}),
        ...(item.agentsStates && Object.keys(item.agentsStates).length ? { states: item.agentsStates } : {})
      });
    case 'webSearch':
      return tool(nativeId, 'web', done ? 'completed' : 'inProgress', done, { tool: 'webSearch', input: { query: item.query }, query: item.query });
    case 'imageView':
      return tool(nativeId, 'tool', 'completed', true, { tool: 'imageView', input: { path: item.path } });
    case 'imageGeneration':
      return tool(nativeId, 'tool', item.status, done, {
        tool: 'imageGeneration', input: { prompt: item.revisedPrompt }, ...(item.savedPath ? { output: String(item.savedPath) } : {})
      });
    case 'contextCompaction':
      return { type: 'item', nativeId, kind: 'compaction', status: done ? 'completed' : 'running', data: {} };
    case 'enteredReviewMode':
      return done ? { type: 'item', nativeId, kind: 'notice', status: 'completed', data: { text: '开始代码审查', level: 'info' } } : null;
    default:
      return null;
  }
}

/// The short name the agent gave a subagent it spawned, from the new thread's `thread/started`:
/// the last part of its `agent_path`, as `hook_inventory` of `/root/hook_inventory`.
export function subagentTaskName(thread: Record<string, any>): string | null {
  const path = thread.source?.subAgent?.thread_spawn?.agent_path;
  return typeof path === 'string' && path ? path.split('/').filter(Boolean).at(-1) ?? null : null;
}

/// The questions of a message Codex sends without waiting for the answer (`request_user_input_async`):
/// the user's next message answers them.
export function asyncQuestions(item: CodexItem): Question[] {
  const questions = Array.isArray(item.questions) ? item.questions as { title?: unknown; options?: unknown }[] : [];
  return questions.filter(question => String(question.title ?? '').trim()).map((question, index) => ({
    id: `q${index + 1}`,
    header: '',
    question: String(question.title),
    options: (Array.isArray(question.options) ? question.options : []).map(option => ({ label: String(option), description: '' })),
    multiSelect: false
  }));
}

/// `turn/plan/updated` as the turn's todo list. Codex says a step in progress is `inProgress`
/// (0.174); the apps' is `in_progress`.
export function todoEvent(threadId: string, params: Record<string, any>): AgentItemEvent {
  const steps = (Array.isArray(params.plan) ? params.plan : []) as { step?: string; status?: string }[];
  return {
    type: 'item', nativeId: `${threadId}:todo:${params.turnId}`, kind: 'todo', status: 'completed',
    data: {
      tool: 'update_plan', input: {}, entries: steps.map(step => ({ text: String(step.step ?? ''), status: step.status === 'inProgress' ? 'in_progress' : String(step.status ?? 'pending') })),
      ...(params.explanation ? { explanation: String(params.explanation) } : {})
    }
  };
}

function tool(nativeId: string, kind: ItemKind, codexStatus: unknown, done: boolean, data: Record<string, unknown>): AgentItemEvent {
  return { type: 'item', nativeId, kind, status: toolStatus(codexStatus, done), data };
}

function withMedia(event: AgentItemEvent, result: unknown): AgentItemEvent {
  const media = inlineMedia(result);
  return media.length ? { ...event, inlineMedia: media } : event;
}

function toolStatus(status: unknown, done: boolean): ItemStatus {
  if (status === 'failed' || status === 'declined') return 'failed';
  if (status === 'completed' || done) return 'completed';
  return 'running';
}

/// The end of a turn as `turn/completed` reports it.
export function turnEnded(turn: Record<string, any>, usage: ModelUsage[] | null, resetAt: string | null): AgentEvent {
  const status = turn.status === 'interrupted' ? 'interrupted' : turn.status === 'failed' ? 'failed' : 'completed';
  return {
    type: 'turnEnded',
    status,
    failure: status === 'failed' ? failureOf(turn.error ?? {}, resetAt) : null,
    usage,
    durationMs: typeof turn.durationMs === 'number' ? turn.durationMs : null,
    nativeTurnId: typeof turn.id === 'string' ? turn.id : null
  };
}

/// Whether a failed turn hit a usage limit, which then needs its reset time.
/// Codex allows one writer to a thread: another Codex has it open, which only the user can close.
export function occupied(error: unknown): never {
  if (/already has an active writer/i.test(error instanceof Error ? error.message : '')) throw new Error('这个对话正在 Codex 里打开，先在 Codex 里关掉它');
  throw error;
}

export function isUsageLimit(error: Record<string, any> | undefined): boolean {
  return failureClass(errorCode(error?.codexErrorInfo)) === 'usage_limit';
}

/// What is in the session's history that the model will not take: reasoning sealed for another model
/// or account, in every request from then on.
const SESSION_UNUSABLE = /encrypted content .* could not be verified|invalid_encrypted_content|unsupported_persisted_item_context/i;

function failureOf(error: Record<string, any>, resetAt: string | null): Failure {
  const code = errorCode(error.codexErrorInfo);
  const message = String(error.message ?? 'Codex 运行失败');
  const kind = SESSION_UNUSABLE.test(message) ? 'session' : failureClass(code);
  return {
    class: kind, message, code,
    ...(kind === 'usage_limit' ? { resetAt } : {})
  };
}

function errorCode(info: unknown): string | null {
  if (typeof info === 'string') return info;
  if (info && typeof info === 'object') return Object.keys(info)[0] ?? null;
  return null;
}

function failureClass(code: string | null): FailureClass {
  switch (code) {
    case 'usageLimitExceeded': case 'rateLimitExceeded': case 'sessionBudgetExceeded': return 'usage_limit';
    case 'contextWindowExceeded': return 'context_full';
    case 'unauthorized': return 'auth';
    case 'cyberPolicy': case 'misalignmentPolicyViolation': return 'refused';
    case 'httpConnectionFailed': case 'responseStreamConnectionFailed': case 'responseStreamDisconnected':
    case 'responseTooManyFailedAttempts': return 'transport';
    case null: return 'unknown';
    default: return 'provider';
  }
}

/// A turn's usage, summed from `thread/tokenUsage/updated`: each report's `last` is one model
/// request. Codex counts cached input inside `inputTokens`; the Host keeps them apart.
export class TurnUsageCounter {
  #usage: ModelUsage | null = null;

  reset(): void {
    this.#usage = null;
  }

  add(last: Record<string, any>, model: string | null): void {
    const cached = Number(last.cachedInputTokens ?? 0);
    const current = this.#usage ?? {
      model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUSD: null, requests: 0
    };
    this.#usage = {
      ...current,
      inputTokens: current.inputTokens + Math.max(0, Number(last.inputTokens ?? 0) - cached),
      outputTokens: current.outputTokens + Number(last.outputTokens ?? 0),
      cacheReadTokens: current.cacheReadTokens + cached,
      cacheWriteTokens: current.cacheWriteTokens + Number(last.cacheWriteInputTokens ?? 0),
      reasoningTokens: (current.reasoningTokens ?? 0) + Number(last.reasoningOutputTokens ?? 0),
      requests: (current.requests ?? 0) + 1
    };
  }

  /// What the turn has used so far.
  get(): ModelUsage[] | null {
    return this.#usage ? [this.#usage] : null;
  }

  take(): ModelUsage[] | null {
    const usage = this.get();
    this.#usage = null;
    return usage;
  }
}

/// Context use from a token report: the latest request's tokens against the model's window.
export function contextOf(tokenUsage: Record<string, any>): { usedTokens: number; maxTokens: number } | null {
  const window = Number(tokenUsage.modelContextWindow);
  return Number.isFinite(window) && window > 0 ? { usedTokens: Number(tokenUsage.last?.totalTokens ?? 0), maxTokens: window } : null;
}

/// A tool's result as text. Pictures, sound and files in it come as base64 and are left out, as
/// Claude Code's results leave them.
function textOf(value: unknown): string {
  return withoutInlineData(partsText(value));
}

function partsText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(partsText).filter(Boolean).join('\n');
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.text === 'string') return record.text;
    if (BINARY_PARTS.has(String(record.type)) || typeof record.blob === 'string') return '';
    if (record.resource && typeof record.resource === 'object') return partsText(record.resource);
    if (Array.isArray(record.content)) return partsText(record.content);
    if (typeof record.message === 'string') return record.message;
    return JSON.stringify(value, null, 2);
  }
  return value == null ? '' : String(value);
}

const BINARY_PARTS = new Set(['image', 'audio', 'inputImage', 'input_image']);
