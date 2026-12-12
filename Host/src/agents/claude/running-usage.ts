import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { ModelUsage } from '../../contracts/records.ts';

interface CallUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/// The open turn's model calls as its messages show them, subagents' too, by model: how many, and
/// what they used so far. The turn's end has Claude Code's own totals, with their cost. A message
/// comes in several parts, each with its call's usage, whose output is whole only in the stream's
/// `message_delta` (2.1.345); a subagent's calls are not streamed, so their output stays low.
export class RunningUsage {
  #calls = new Map<string, Map<string, CallUsage>>();
  /// The main thread's message being streamed.
  #streaming: string | null = null;

  clear(): void {
    this.#calls.clear();
    this.#streaming = null;
  }

  /// Takes in a message; whether a call's usage came with it.
  note(message: SDKMessage): boolean {
    if (message.type === 'assistant') {
      const { id, model, usage } = message.message;
      if (!id || !model) return false;
      let calls = this.#calls.get(model);
      if (!calls) this.#calls.set(model, calls = new Map());
      if (calls.has(id)) return false;
      calls.set(id, usage ?? {});
      return Boolean(usage);
    }
    if (message.type !== 'stream_event' || message.parent_tool_use_id) return false;
    const event = message.event;
    if (event.type === 'message_start') this.#streaming = event.message.id;
    if (event.type !== 'message_delta' || !this.#streaming) return false;
    for (const calls of this.#calls.values()) {
      const call = calls.get(this.#streaming);
      if (call) calls.set(this.#streaming, { ...call, output_tokens: event.usage?.output_tokens ?? call.output_tokens });
    }
    return true;
  }

  /// Model calls, by model.
  requests(): Map<string, number> {
    return new Map([...this.#calls].map(([model, calls]) => [model, calls.size]));
  }

  usage(): ModelUsage[] {
    return [...this.#calls].map(([model, calls]) => {
      const sum = (field: keyof CallUsage) => [...calls.values()].reduce((total, call) => total + (call[field] ?? 0), 0);
      return {
        model, inputTokens: sum('input_tokens'), outputTokens: sum('output_tokens'), cacheReadTokens: sum('cache_read_input_tokens'),
        cacheWriteTokens: sum('cache_creation_input_tokens'), reasoningTokens: null, costUSD: null, requests: calls.size
      };
    });
  }
}
