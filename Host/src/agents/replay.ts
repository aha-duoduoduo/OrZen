import type { AgentEvent, HistoryEntry, OpenSessionOptions } from '../contracts/agents.ts';
import { errorText } from '../contracts/errors.ts';

// What adapters share when writing history into a native session.

/// Writes into the native session what it has not seen (`OpenSessionOptions.history`), with `write`,
/// and tells the listener it is in. When that fails, `failed` hears why and the session opens
/// without it. What `write` gave; null when nothing was written.
export async function writeHistory<T>(
  options: Pick<OpenSessionOptions, 'history' | 'nativeId'>, listener: (event: AgentEvent) => void,
  failed: (details: Record<string, unknown>) => void, write: (history: HistoryEntry[]) => Promise<T>
): Promise<T | null> {
  if (!options.history?.length) return null;
  try {
    const written = await write(options.history);
    listener({ type: 'historyWritten' });
    return written;
  } catch (error) {
    failed({ nativeId: options.nativeId, error: errorText(error) });
    return null;
  }
}

/// A name or ID as the model APIs take one: letters, digits, `_` and `-`.
export function apiName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'tool';
}

/// A call's input as the object APIs want.
export function objectInput(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : { input };
}

export function failedOutput(text: string, failed: boolean | undefined): string {
  return text || (failed ? '(failed, no output)' : '(no output)');
}
