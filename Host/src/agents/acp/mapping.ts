import type { SessionUpdate, ToolCallContent, ToolCallStatus, ToolCallUpdate } from '@agentclientprotocol/sdk';
import type { AgentEvent } from '../../contracts/agents.ts';
import type { ItemStatus } from '../../contracts/records.ts';
import { classifyTool, withoutInlineData, type ToolItem } from '../tools.ts';

type AcpMapped =
  | AgentEvent
  | { type: 'commands'; commands: { name: string; description: string }[] };

/// Turns ACP session updates into items. ACP streams text without a closing message, so a text
/// item ends when something else starts (a tool call, thinking) or the turn ends, and its full
/// text is reported then. Native IDs carry this session's prefix: agents number tool calls per
/// session, and one conversation can span several sessions.
export class AcpUpdateMapper {
  #prefix: string;
  #count = 0;
  /// The turn the session is in: each turn's plan is an item of its own.
  #turn = 0;
  #open: { nativeId: string; kind: 'assistant' | 'reasoning'; text: string } | null = null;
  /// Each tool call as last reported, with every field an update has sent so far.
  #tools = new Map<string, { status: ItemStatus; call: ToolCallUpdate }>();

  constructor(prefix: string) {
    this.#prefix = prefix;
  }

  beginTurn(): void {
    this.#turn += 1;
    // A permission request asks about a running call: the finished ones are not looked up again.
    for (const [id, tool] of this.#tools) if (tool.status !== 'running') this.#tools.delete(id);
  }

  toolId(toolCallId: string): string {
    return `${this.#prefix}:${toolCallId}`;
  }

  /// What a tool call is, for a permission request about it.
  tool(call: ToolCallUpdate): ToolItem {
    return toolItem({ ...this.#tools.get(call.toolCallId)?.call, ...defined(call) });
  }

  map(update: SessionUpdate): AcpMapped[] {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        if (update.content.type !== 'text') return [];
        const kind = update.sessionUpdate === 'agent_message_chunk' ? 'assistant' : 'reasoning';
        const events = this.#open && this.#open.kind !== kind ? this.finish() : [];
        this.#open ??= { nativeId: `${this.#prefix}:${kind}:${this.#count++}`, kind, text: '' };
        this.#open.text += update.content.text;
        events.push({ type: 'delta', nativeId: this.#open.nativeId, kind, text: update.content.text });
        return events;
      }
      case 'tool_call': {
        const status = toolStatus(update.status ?? 'pending');
        const item = toolItem(update);
        this.#tools.set(update.toolCallId, { status, call: update });
        return [...this.finish(), {
          type: 'item', nativeId: this.toolId(update.toolCallId), kind: item.kind, status,
          data: { ...item.data, ...output(update.content, update.rawOutput) }
        }];
      }
      case 'tool_call_update': {
        const known = this.#tools.get(update.toolCallId);
        const status = update.status ? toolStatus(update.status) : known?.status ?? 'running';
        const call = { ...known?.call, ...defined(update) };
        const item = toolItem(call);
        this.#tools.set(update.toolCallId, { status, call });
        return [{
          type: 'item', nativeId: this.toolId(update.toolCallId), kind: item.kind, status,
          data: { ...item.data, ...output(update.content ?? undefined, update.rawOutput) }
        }];
      }
      case 'plan':
        return [{
          type: 'item', nativeId: `${this.#prefix}:plan:${this.#turn}`, kind: 'todo', status: 'completed',
          data: { tool: 'plan', input: {}, entries: update.entries.map(entry => ({ text: entry.content, status: entry.status })) }
        }];
      case 'usage_update':
        return [{ type: 'info', context: { usedTokens: update.used, maxTokens: update.size } }];
      case 'current_mode_update':
        return [{ type: 'info', permissionMode: update.currentModeId }];
      case 'session_info_update':
        return update.title?.trim() ? [{ type: 'info', title: update.title.trim() }] : [];
      case 'available_commands_update':
        return [{
          type: 'commands',
          commands: update.availableCommands.map(command => ({ name: command.name, description: command.description }))
        }];
      default:
        return [];
    }
  }

  /// Closes the text item being streamed with its full text.
  finish(): AgentEvent[] {
    const open = this.#open;
    this.#open = null;
    if (!open) return [];
    return [{ type: 'item', nativeId: open.nativeId, kind: open.kind, status: 'completed', data: { text: open.text } }];
  }
}

/// A tool call by ACP's tool kind. Agents that wrap Claude Code name the underlying tool in
/// `_meta`, which says more than the kind.
function toolItem(call: ToolCallUpdate): ToolItem {
  const title = call.title ?? '';
  const input = (call.rawInput ?? {}) as Record<string, unknown>;
  const native = (call._meta as { claudeCode?: { toolName?: unknown } } | null | undefined)?.claudeCode?.toolName;
  if (typeof native === 'string') {
    const item = classifyTool(native, input);
    return { kind: item.kind, data: { ...item.data, title } };
  }
  const base = { tool: title || 'tool', input, title };
  const paths = (call.locations ?? []).map(location => location.path);
  switch (call.kind) {
    case 'execute':
      return { kind: 'command', data: { ...base, command: commandText(input.command) ?? title } };
    case 'read':
      return { kind: 'search', data: { ...base, path: paths[0] } };
    case 'search':
      return { kind: 'search', data: { ...base, pattern: input.pattern ?? input.query } };
    case 'edit':
    case 'delete':
    case 'move':
      return { kind: 'file_change', data: { ...base, changes: paths.map(path => ({ path, kind: call.kind === 'edit' ? 'update' : call.kind })) } };
    case 'fetch':
      return { kind: 'web', data: { ...base, url: input.url, query: input.query } };
    default:
      return { kind: 'tool', data: base };
  }
}

function defined(update: ToolCallUpdate): ToolCallUpdate {
  return Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined && value !== null)) as ToolCallUpdate;
}

function commandText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(String).join(' ');
  return undefined;
}

function toolStatus(status: ToolCallStatus): ItemStatus {
  if (status === 'completed') return 'completed';
  if (status === 'failed') return 'failed';
  return 'running';
}

function output(content: ToolCallContent[] | undefined, rawOutput: unknown): { output?: string } {
  const parts = (content ?? []).map(part => {
    if (part.type === 'content') return part.content.type === 'text' ? part.content.text : '';
    if (part.type === 'diff') return part.path;
    return '';
  }).filter(Boolean);
  if (!parts.length && rawOutput !== undefined && rawOutput !== null) {
    parts.push(typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput, null, 2));
  }
  // A picture or file a tool writes into its text is left out, as for the other agents.
  return parts.length ? { output: withoutInlineData(parts.join('\n')) } : {};
}
