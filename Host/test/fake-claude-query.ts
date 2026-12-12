import type { Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

/// Claude Code as the session drives it: the test says what it streams, and sees what it is sent.
export function fakeClaude() {
  const sent: SDKUserMessage[] = [];
  /// The calls it was asked to move to the background, and the messages it was asked to drop.
  const moved: string[] = [];
  const dropped: string[] = [];
  const out: SDKMessage[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  let failure: Error | null = null;
  const say = (message: object) => { out.push(message as SDKMessage); wake?.(); };
  const make = (prompt: AsyncIterable<SDKUserMessage>): Query => {
    void (async () => { for await (const message of prompt) sent.push(message); })();
    const messages = (async function* () {
      while (!closed) {
        const next = out.shift();
        if (!next && failure) throw failure;
        if (next) yield next;
        else await new Promise<void>(resolve => { wake = resolve; });
      }
    })();
    return Object.assign(messages, {
      backgroundTasks: async (id: string) => { moved.push(id); return !id.startsWith('mcp'); },
      cancelAsyncMessage: async (id: string) => { dropped.push(id); return true; },
      interrupt: async () => {},
      getContextUsage: async () => ({ totalTokens: 0, maxTokens: 1 }),
      close: () => { closed = true; wake?.(); }
    }) as unknown as Query;
  };
  const stream = (event: object) => say({ type: 'stream_event', parent_tool_use_id: null, event });
  /// Its stream ends with this error once what it said is read, as the SDK's does when Claude Code exits on one.
  const fail = (message: string) => { failure = new Error(message); wake?.(); };
  return { sent, moved, dropped, say, stream, fail, make };
}
