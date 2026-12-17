import { IMPLAUSIBLE_USAGE } from './protocol.ts';

interface Usage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
}

interface Message {
  role: string;
  usage?: Usage;
  [key: string]: unknown;
}

interface Context {
  model?: { contextWindow?: number };
}

export interface UsageApi {
  on(event: 'message_end', handler: (event: { message: Message }, context: Context) => Promise<{ message: Message } | undefined>): void;
  on(event: 'context', handler: (event: { messages: Message[] }, context: Context) => Promise<{ messages: Message[] } | undefined>): void;
}

const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

export function implausible(usage: Usage | undefined, contextWindow: number | undefined): boolean {
  if (!usage || !contextWindow || contextWindow <= 0) return false;
  const total = usage.totalTokens || (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  return total > contextWindow;
}

function cleared(message: Message): Message {
  return { ...message, usage: { ...NO_USAGE }, [IMPLAUSIBLE_USAGE]: message.usage };
}

export function guardUsage(pi: UsageApi): void {
  // A response as it ends: kept with no usage, so later requests and Pi's compaction do not go by it.
  pi.on('message_end', async (event, context) => {
    if (event.message.role !== 'assistant' || !implausible(event.message.usage, context.model?.contextWindow)) return undefined;
    return { message: cleared(event.message) };
  });
  // One kept from before, in a session that has been stuck since: each request goes without it.
  pi.on('context', async (event, context) => {
    const window = context.model?.contextWindow;
    if (!event.messages.some(message => message.role === 'assistant' && implausible(message.usage, window))) return undefined;
    return { messages: event.messages.map(message => message.role === 'assistant' && implausible(message.usage, window) ? cleared(message) : message) };
  });
}
