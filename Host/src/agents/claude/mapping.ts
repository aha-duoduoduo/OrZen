import type { SDKMessage, SDKRateLimitInfo, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentEvent, AgentInfoEvent } from '../../contracts/agents.ts';
import type { ItemKind, ItemStatus } from '../../contracts/records.ts';
import { classifyTool, inlineMedia, textParts, withoutInlineData } from '../tools.ts';
import { PartialInput } from './partial-input.ts';

type BlockKind = 'assistant' | 'reasoning';
type Counters = Record<BlockKind, number>;

type MappedEvent = AgentEvent | { type: 'result'; result: SDKResultMessage };

/// Turns the Agent SDK's messages into items. Streamed blocks and the complete messages that
/// follow them describe the same text, so both sides name a block the same way: the API message
/// ID, the block kind and its count within that message. Tool calls use their own IDs.
export class ClaudeMessageMapper {
  #streamed = new Map<string, Counters>();
  #completed = new Map<string, Counters>();
  #streamMessageId: string | null = null;
  #streamBlocks = new Map<number, { nativeId: string; kind: BlockKind } | null>();
  /// The tool calls being written, by block: what is whole of their input so far.
  #streamTools = new Map<number, { id: string; name: string; input: PartialInput }>();
  #toolKinds = new Map<string, ItemKind>();
  /// The model is writing a tool call on the main thread: its block has started and not stopped.
  #writingTool = false;
  get writingTool(): boolean { return this.#writingTool; }
  #limits = new Map<string, string | null>();
  /// The compaction running, until its boundary comes.
  #compacting: string | null = null;
  get compacting(): boolean { return this.#compacting !== null; }
  /// Subagents and commands working in the background, by the call that started them.
  #background = new Set<string>();
  /// Subagents that have not reported yet, wherever they work: what Claude Code says they are
  /// doing is for them alone.
  #working = new Set<string>();
  /// Subagents the turn waits on: the main thread started them and their results have not come.
  readonly waiting = new Set<string>();
  /// Commands the main thread runs in the foreground, with when each started.
  readonly commands = new Map<string, number>();
  /// The call that started each subagent, by Claude Code's task id. A message sent to one that
  /// finished (SendMessage) starts it again under that call's id, and it works on as before.
  #tasks = new Map<string, string>();
  /// The call that started a subagent this process did not see start, from the session's record.
  readonly #startedBy: (taskId: string) => string | null;

  constructor(startedBy: (taskId: string) => string | null = () => null) {
    this.#startedBy = startedBy;
  }
  /// The turn's last entry in the session record, where a fork keeps everything up to and
  /// including this turn (the SDK refuses an earlier point), and the error the API attached to the
  /// last assistant message.
  lastEntryId: string | null = null;
  lastError: string | null = null;
  /// What Claude Code said about that error, in the message it made up for it.
  lastErrorText: string | null = null;
  /// Why the turn's compaction failed, as Claude Code says (`compact_error`): it still ends the turn
  /// with a successful result, its words the answer (2.1.318).
  compactionError: string | null = null;

  beginTurn(): void {
    this.lastEntryId = null;
    this.lastError = null;
    this.lastErrorText = null;
    this.compactionError = null;
    this.waiting.clear();
    this.commands.clear();
  }

  /// When a plan limit that blocks requests lifts, if one does: the latest of the blocked windows.
  usageLimit(): { resetAt: string | null } | null {
    if (!this.#limits.size) return null;
    const times = [...this.#limits.values()];
    if (times.some(time => time === null)) return { resetAt: null };
    return { resetAt: (times as string[]).sort().at(-1) ?? null };
  }

  map(message: SDKMessage): MappedEvent[] {
    switch (message.type) {
      case 'stream_event':
        return message.parent_tool_use_id ? [] : this.#stream(message.event as StreamEvent);
      case 'assistant':
        if (!message.parent_tool_use_id) {
          this.lastEntryId = message.uuid;
          this.lastError = message.error ?? null;
          // An API error comes as a message Claude Code writes itself: it is the turn's failure,
          // said there, not an answer.
          if (message.error) {
            this.lastErrorText = textParts((message.message as AssistantContent).content, '').trim() || null;
            return [];
          }
        }
        return this.#assistant(message.message as AssistantContent, message.parent_tool_use_id);
      case 'user':
        if (!message.parent_tool_use_id && message.uuid) this.lastEntryId = message.uuid;
        return this.#toolResults(message.message.content, message.tool_use_result);
      case 'result':
        this.#writingTool = false;
        return [{ type: 'result', result: message }];
      case 'system':
        return this.#system(message as SystemMessage);
      case 'rate_limit_event':
        this.#rateLimit(message.rate_limit_info);
        return [];
      default:
        return [];
    }
  }

  #stream(event: StreamEvent): MappedEvent[] {
    switch (event.type) {
      case 'message_start':
        this.#streamMessageId = event.message.id;
        this.#streamBlocks.clear();
        this.#streamTools.clear();
        this.#writingTool = false;
        return [];
      case 'content_block_start': {
        const block = event.content_block;
        if (isToolUse(block)) {
          this.#writingTool = true;
          this.#streamBlocks.set(event.index, null);
          this.#streamTools.set(event.index, { id: block.id, name: block.name, input: new PartialInput() });
          return [this.#tool(block.id, block.name, {}, null)];
        }
        const kind = blockKind(block.type);
        if (!kind || !this.#streamMessageId) {
          this.#streamBlocks.set(event.index, null);
          return [];
        }
        const nativeId = nextBlockId(this.#streamed, this.#streamMessageId, kind);
        this.#streamBlocks.set(event.index, { nativeId, kind });
        return [{ type: 'item', nativeId, kind, status: 'running', data: { text: '' } }];
      }
      case 'content_block_delta': {
        // A tool call's input as it is written: the step says what it works on as soon as the
        // short fields are whole (a file's path long before the file's text ends).
        if (event.delta.type === 'input_json_delta') {
          const tool = this.#streamTools.get(event.index);
          const fields = tool && typeof event.delta.partial_json === 'string' ? tool.input.add(event.delta.partial_json) : null;
          return tool && fields ? [this.#tool(tool.id, tool.name, fields, null)] : [];
        }
        const block = this.#streamBlocks.get(event.index);
        const text = event.delta.type === 'text_delta' ? event.delta.text
          : event.delta.type === 'thinking_delta' ? event.delta.thinking
          : undefined;
        return block && text ? [{ type: 'delta', nativeId: block.nativeId, kind: block.kind, text }] : [];
      }
      case 'content_block_stop':
        this.#writingTool = false;
        return [];
      default:
        return [];
    }
  }

  #assistant(message: AssistantContent, parentToolUseId: string | null): MappedEvent[] {
    const events: MappedEvent[] = [];
    for (const block of message.content ?? []) {
      if (isToolUse(block)) {
        events.push(this.#tool(block.id, block.name, block.input ?? {}, parentToolUseId));
        continue;
      }
      const kind = blockKind(block.type);
      if (!kind) continue;
      const text = block.type === 'thinking' ? block.thinking ?? '' : block.text ?? '';
      // A subagent's own messages are not streamed; they are kept under the call that started it.
      const nativeId = nextBlockId(this.#completed, message.id, kind);
      if (parentToolUseId && kind === 'reasoning') continue;
      events.push({
        type: 'item', nativeId, parentNativeId: parentToolUseId, kind, status: 'completed',
        data: { text, ...(message.model ? { model: message.model } : {}) }
      });
    }
    return events;
  }

  #tool(id: string, name: string, input: unknown, parentToolUseId: string | null): MappedEvent {
    const { kind, data } = classifyTool(name, input);
    this.#toolKinds.set(id, kind);
    if (kind === 'subagent') this.#working.add(id);
    if (kind === 'subagent' && !parentToolUseId) this.waiting.add(id);
    if (kind === 'command' && !parentToolUseId) this.commands.set(id, Date.now());
    return { type: 'item', nativeId: id, parentNativeId: parentToolUseId, kind, status: 'running', data };
  }

  /// A subagent starting: under its own call, or again under the call of a message sent to it,
  /// when it works on in the background under the call that started it, a new run.
  #subagentStarted(taskId: string, toolUseId: string): MappedEvent[] {
    if (this.#toolKinds.get(toolUseId) === 'subagent') {
      this.#tasks.set(taskId, toolUseId);
      return [];
    }
    const call = this.#tasks.get(taskId) ?? this.#startedBy(taskId);
    if (!call) return [];
    this.#tasks.set(taskId, call);
    this.#working.add(call);
    this.#background.add(call);
    return [{ type: 'item', nativeId: call, kind: 'subagent', status: 'running', data: { background: true, progress: null } }];
  }

  #toolResults(content: unknown, structured: unknown): MappedEvent[] {
    if (!Array.isArray(content)) return [];
    return content.flatMap((block: ToolResultBlock): MappedEvent[] => {
      if (block?.type !== 'tool_result' || !block.tool_use_id) return [];
      this.waiting.delete(block.tool_use_id);
      this.commands.delete(block.tool_use_id);
      const kind = this.#toolKinds.get(block.tool_use_id) ?? 'tool';
      const output = withoutInlineData(textParts(block.content));
      // A subagent that went to the background answers at once that it did; it goes on working.
      if (kind === 'subagent' && !block.is_error && launched(structured, output)) {
        this.#background.add(block.tool_use_id);
        return [{ type: 'item', nativeId: block.tool_use_id, kind, status: 'running', data: { background: true } }];
      }
      // So does a command started in the background or moved there while it ran; it runs on.
      if (kind === 'command' && !block.is_error && BACKGROUNDED.test(output)) {
        this.#background.add(block.tool_use_id);
        return [{ type: 'item', nativeId: block.tool_use_id, kind, status: 'running', data: { background: true, output } }];
      }
      this.#working.delete(block.tool_use_id);
      const handBack = kind === 'subagent' ? subagentReport(output) : null;
      const media = kind === 'tool' ? inlineMedia(block.content) : [];
      return [{
        type: 'item',
        nativeId: block.tool_use_id,
        kind,
        status: block.is_error ? 'failed' : 'completed',
        data: handBack ?? { output },
        ...(media.length ? { inlineMedia: media } : {})
      }];
    });
  }

  #system(message: SystemMessage): MappedEvent[] {
    if (message.subtype === 'init') {
      const info: AgentInfoEvent = { type: 'info' };
      if (message.model) info.model = message.model;
      if (message.permissionMode) info.permissionMode = message.permissionMode;
      if (message.claude_code_version) info.version = message.claude_code_version;
      return [info];
    }
    if (message.subtype === 'status') {
      const events: MappedEvent[] = [];
      // The mode changed within the session: a plan approved, or Claude Code entering plan mode.
      if (message.permissionMode) events.push({ type: 'info', permissionMode: message.permissionMode });
      if (message.status === 'compacting') events.push(...this.compactionStarted(message.uuid ?? 'status'));
      else if (message.compact_result === 'failed') this.compactionError = message.compact_error ?? '压缩失败';
      if (message.compact_result === 'failed' && this.#compacting) {
        events.push({ type: 'item', nativeId: this.#compacting, kind: 'compaction', status: 'failed', data: { error: message.compact_error ?? null } });
        this.#compacting = null;
      }
      return events;
    }
    if (message.subtype === 'task_started' && message.task_type === 'local_agent' && message.task_id && message.tool_use_id) {
      return this.#subagentStarted(message.task_id, message.tool_use_id);
    }
    const call = (message.task_id && this.#tasks.get(message.task_id)) || message.tool_use_id;
    // While a subagent works, Claude Code writes now and then a line on what it is doing.
    if (message.subtype === 'task_progress' && call && message.summary && this.#working.has(call)) {
      return [{ type: 'item', nativeId: call, kind: 'subagent', status: 'running', data: { progress: message.summary } }];
    }
    // A command in the background reports when it ends, with what it said.
    if (message.subtype === 'task_notification' && call && this.#background.has(call) && this.#toolKinds.get(call) === 'command') {
      this.#background.delete(call);
      return [{ type: 'item', nativeId: call, kind: 'command', status: NOTIFIED[message.status ?? ''] ?? 'completed', data: { output: message.summary ?? '' } }];
    }
    // A subagent in the background reports when it is done or stopped; a later report replaces an earlier one.
    if (message.subtype === 'task_notification' && call && this.#background.has(call)) {
      this.#working.delete(call);
      const usage = message.usage;
      return [{
        type: 'item', nativeId: call, kind: 'subagent', status: NOTIFIED[message.status ?? ''] ?? 'completed',
        data: {
          output: withoutInlineData(message.handback_report?.text ?? message.summary ?? ''),
          ...(usage ? { subagentTokens: usage.total_tokens ?? null, toolUses: usage.tool_uses ?? null, durationMs: usage.duration_ms ?? null } : {})
        }
      }];
    }
    if (message.subtype === 'compact_boundary' && message.uuid) {
      this.lastEntryId = message.uuid;
      const nativeId = this.#compacting ?? message.uuid;
      this.#compacting = null;
      return [{
        type: 'item', nativeId, kind: 'compaction', status: 'completed',
        data: { trigger: message.compact_metadata?.trigger ?? 'manual' }
      }];
    }
    return [];
  }

  /// Compaction as it starts, so it shows while it runs; its boundary finishes the same item.
  compactionStarted(key: string): MappedEvent[] {
    if (this.#compacting) return [];
    this.#compacting = `compaction:${key}`;
    return [{ type: 'item', nativeId: this.#compacting, kind: 'compaction', status: 'running', data: {} }];
  }

  /// Plan limits that block requests, by window, until the API reports them allowed again. Extra
  /// usage that is allowed lets requests through, so it does not count as blocked.
  #rateLimit(info: SDKRateLimitInfo | undefined): void {
    if (!info) return;
    const type = info.rateLimitType ?? 'unknown';
    const overage = info.overageStatus === 'allowed' || info.overageStatus === 'allowed_warning' || info.isUsingOverage === true;
    if (info.status === 'rejected' && !overage) {
      const reset = typeof info.resetsAt === 'number' && info.resetsAt > 0 ? new Date(info.resetsAt * 1000).toISOString() : null;
      this.#limits.set(type, reset);
    } else {
      this.#limits.delete(type);
    }
  }
}

/// Claude Code hands a subagent's report back to the model in a frame: a preamble, the report
/// indented two spaces, the agent's id and what it used. The report is what people read; the id
/// and the usage are kept beside it.
export function subagentReport(text: string): Record<string, unknown> | null {
  const marker = 'The report follows:';
  if (!text.startsWith('[Subagent hand-back]') || !text.includes(marker)) return null;
  let body = text.slice(text.indexOf(marker) + marker.length);
  const tail = body.search(/\nagentId: /);
  if (tail >= 0) body = body.slice(0, tail);
  const report = body.split('\n').map(line => line.startsWith('  ') ? line.slice(2) : line).join('\n').trim();
  const number = (name: string) => {
    const match = new RegExp(`${name}: (\\d+)`).exec(text);
    return match ? Number(match[1]) : null;
  };
  return {
    output: report,
    nativeAgentId: /agentId: (\S+)/.exec(text)?.[1] ?? null,
    subagentTokens: number('subagent_tokens'),
    toolUses: number('tool_uses'),
    durationMs: number('duration_ms')
  };
}

function nextBlockId(counters: Map<string, Counters>, messageId: string, kind: BlockKind): string {
  const current = counters.get(messageId) ?? { assistant: 0, reasoning: 0 };
  const index = current[kind];
  counters.set(messageId, { ...current, [kind]: index + 1 });
  return `${messageId}:${kind}:${index}`;
}

function blockKind(type: string): BlockKind | null {
  if (type === 'text') return 'assistant';
  if (type === 'thinking') return 'reasoning';
  return null;
}

const NOTIFIED: Record<string, ItemStatus> = { completed: 'completed', failed: 'failed', stopped: 'interrupted', killed: 'interrupted' };
/// What Claude Code answers for a command that goes on in the background (2.1.318): started there
/// (`run_in_background`), or moved there while it ran.
const BACKGROUNDED = /^Command (?:running in background|was manually backgrounded by user) with ID:/;

/// Claude Code's answer to a subagent call that went to the background: the agent was launched.
function launched(structured: unknown, output: string): boolean {
  const value = structured as { status?: unknown; isAsync?: unknown } | null | undefined;
  return value?.status === 'async_launched' || value?.isAsync === true || output.startsWith('Async agent launched successfully.');
}

// The parts of SDK and API types this mapping reads.

type StreamEvent =
  | { type: 'message_start'; message: { id: string } }
  | { type: 'content_block_start'; index: number; content_block: ContentBlock }
  | { type: 'content_block_delta'; index: number; delta: StreamDelta }
  | { type: 'content_block_stop' | 'message_delta' | 'message_stop' };

interface ContentBlock {
  type: string;
  id?: string;
  name?: string;
  input?: unknown;
  text?: string;
  thinking?: string;
}

type ToolUseBlock = ContentBlock & { id: string; name: string };

function isToolUse(block: ContentBlock): block is ToolUseBlock {
  return (block.type === 'tool_use' || block.type === 'server_tool_use') &&
    typeof block.id === 'string' && typeof block.name === 'string';
}

interface StreamDelta {
  type: string;
  text?: string;
  thinking?: string;
  partial_json?: string;
}

interface AssistantContent {
  id: string;
  model?: string;
  content?: ContentBlock[];
}

interface ToolResultBlock {
  type?: string;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

interface SystemMessage {
  type: 'system';
  subtype: string;
  uuid?: string;
  model?: string;
  permissionMode?: string;
  claude_code_version?: string;
  compact_metadata?: { trigger?: string };
  compact_result?: 'success' | 'failed';
  compact_error?: string;
  tool_use_id?: string;
  task_id?: string;
  task_type?: string;
  /// A task's state, or what a status message says Claude Code is doing (`compacting`).
  status?: string | null;
  summary?: string;
  usage?: { total_tokens?: number; tool_uses?: number; duration_ms?: number };
  handback_report?: { text?: string };
}
