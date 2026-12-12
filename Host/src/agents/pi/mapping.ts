import type { AgentEvent, AgentTurnEndedEvent } from '../../contracts/agents.ts';
import type { Failure, ModelUsage } from '../../contracts/records.ts';
import { classifyTool, inlineMedia, textParts, withoutInlineData } from '../tools.ts';
import { BACKGROUND_MESSAGE } from './extension/protocol.ts';
import type { PiRecord } from './rpc.ts';

/// Turns Pi's session events into items. Assistant messages are numbered as they start; their
/// blocks are named by message and content index, so streamed pieces and the finished message
/// land on the same item. Tool calls use their own IDs. Usage adds up per model over the turn.
export class PiEventMapper {
  #prefix: string;
  #messages = 0;
  /// Compactions so far: two with no message between them are two items.
  #compactions = 0;
  #notes = 0;
  #message: string | null = null;
  #usage = new Map<string, ModelUsage>();
  #error: string | null = null;
  #truncated = false;

  constructor(prefix: string) {
    this.#prefix = prefix;
  }

  beginTurn(): void {
    this.#usage.clear();
    this.#error = null;
    this.#truncated = false;
  }

  map(record: PiRecord): AgentEvent[] {
    switch (record.type) {
      case 'message_start':
        if (record.message?.role === 'assistant') this.#message = `${this.#prefix}:${this.#messages++}`;
        return [];
      case 'message_update': {
        const update = record.assistantMessageEvent ?? {};
        if (!this.#message || (update.type !== 'text_delta' && update.type !== 'thinking_delta')) return [];
        const kind = update.type === 'text_delta' ? 'assistant' : 'reasoning';
        return [{ type: 'delta', nativeId: `${this.#message}:${update.contentIndex}`, kind, text: String(update.delta ?? '') }];
      }
      case 'message_end':
        if (record.message?.role === 'custom' && record.message.customType === BACKGROUND_MESSAGE) {
          return [{
            type: 'item', nativeId: `${this.#prefix}:background:${this.#notes++}`, kind: 'notice', status: 'completed',
            data: { text: String(record.message.details?.summary ?? ''), level: 'info' }
          }];
        }
        return record.message?.role === 'assistant' ? this.#assistant(record.message) : [];
      case 'tool_execution_start':
      case 'tool_execution_update':
      case 'tool_execution_end': {
        const { kind, data } = classifyTool(String(record.toolName), record.args ?? {});
        const done = record.type === 'tool_execution_end';
        const result = done ? record.result : record.partialResult;
        const media = done && kind === 'tool' ? inlineMedia(result) : [];
        return [{
          type: 'item', nativeId: `${this.#prefix}:${record.toolCallId}`, kind,
          status: done ? (record.isError ? 'failed' : 'completed') : 'running',
          data: { ...(record.type === 'tool_execution_start' ? data : {}), ...(result ? { output: withoutInlineData(textParts(result.content)) } : {}) },
          ...(media.length ? { inlineMedia: media } : {})
        }];
      }
      case 'compaction_start':
        return [{
          type: 'item', nativeId: `${this.#prefix}:compaction:${this.#compactions}`, kind: 'compaction', status: 'running',
          data: { trigger: record.reason === 'manual' ? 'manual' : 'auto' }
        }];
      case 'compaction_end':
        return [{
          type: 'item', nativeId: `${this.#prefix}:compaction:${this.#compactions++}`, kind: 'compaction',
          status: record.result ? 'completed' : record.aborted ? 'interrupted' : 'failed',
          data: { trigger: record.reason === 'manual' ? 'manual' : 'auto', ...(record.errorMessage ? { error: String(record.errorMessage) } : {}) }
        }];
      default:
        return [];
    }
  }

  /// The turn's end, once Pi has no more work for it.
  settled(record: PiRecord): AgentTurnEndedEvent {
    const status = record.aborted ? 'interrupted' : this.#error ? 'failed' : 'completed';
    return {
      type: 'turnEnded', status, durationMs: null, usage: this.#usage.size ? [...this.#usage.values()] : null,
      failure: status === 'failed' ? (this.#truncated ? { class: 'truncated', message: this.#error! } : classify(this.#error!)) : null
    };
  }

  #assistant(message: PiRecord): AgentEvent[] {
    const key = this.#message ?? `${this.#prefix}:${this.#messages++}`;
    this.#message = null;
    this.#count(message);
    // The turn ends as its last response did: Pi retries a failed or cut-off one, and a retry that
    // answers leaves nothing failed.
    this.#error = message.stopReason === 'error' ? String(message.errorMessage ?? 'Pi 运行失败')
      : message.stopReason === 'length' ? `回复到了输出上限就停了（输出 ${Number(message.usage?.output ?? 0)} 个 Token）`
      : null;
    this.#truncated = message.stopReason === 'length';
    const content = Array.isArray(message.content) ? message.content as PiRecord[] : [];
    const used: AgentEvent[] = message.usage ? [{ type: 'info', usage: [...this.#usage.values()] }] : [];
    return used.concat(content.flatMap((block, index): AgentEvent[] => {
      if (block.type === 'text') {
        return [{ type: 'item', nativeId: `${key}:${index}`, kind: 'assistant', status: 'completed', data: { text: String(block.text ?? ''), model: message.model } }];
      }
      if (block.type === 'thinking') {
        return [{ type: 'item', nativeId: `${key}:${index}`, kind: 'reasoning', status: 'completed', data: { text: String(block.thinking ?? '') } }];
      }
      return [];
    }));
  }

  #count(message: PiRecord): void {
    const usage = message.usage;
    if (!usage) return;
    const model = message.provider ? `${message.provider}/${message.model}` : String(message.model ?? 'unknown');
    const current = this.#usage.get(model) ?? {
      model, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUSD: 0, requests: 0
    };
    this.#usage.set(model, {
      ...current,
      inputTokens: current.inputTokens + Number(usage.input ?? 0),
      outputTokens: current.outputTokens + Number(usage.output ?? 0),
      cacheReadTokens: current.cacheReadTokens + Number(usage.cacheRead ?? 0),
      cacheWriteTokens: current.cacheWriteTokens + Number(usage.cacheWrite ?? 0),
      reasoningTokens: (current.reasoningTokens ?? 0) + Number(usage.reasoning ?? 0),
      costUSD: (current.costUSD ?? 0) + Number(usage.cost?.total ?? 0),
      requests: (current.requests ?? 0) + 1
    });
  }
}

/// Pi reports a provider's failure as text; its wording tells the kind.
export function classify(message: string): Failure {
  const text = message.toLowerCase();
  const kind = /\b429\b|rate.?limit|quota|usage limit|insufficient/.test(text) ? 'usage_limit'
    : /context|too long|too many tokens/.test(text) ? 'context_full'
    : /\b401\b|\b403\b|unauthori[sz]ed|api key|auth/.test(text) ? 'auth'
    : /network|econn|timed? ?out|fetch failed|socket/.test(text) ? 'transport'
    : 'provider';
  return { class: kind, message, ...(kind === 'usage_limit' ? { resetAt: null } : {}) };
}
