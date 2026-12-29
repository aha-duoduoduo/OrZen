export const ERROR_CODES = ['not_found', 'invalid', 'busy', 'expired', 'unsupported', 'forbidden', 'conflict', 'unknown_method', 'internal'] as const;
export type ErrorCode = typeof ERROR_CODES[number];

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class HostError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/// Work that was told to end and was not seen to: it may still write files.
export class WorkLeft extends Error {
  readonly code = 'work_left';
}

/// Also of one that came from another machine, which keeps its code alone.
export function leftWork(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'work_left';
}

/// What the call gives, unless `signal` aborts first: the message it is for is not to go any more.
export async function unlessGivenUp<T>(call: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return call;
  let giveUp = () => {};
  const given = new Promise<never>((_, reject) => { giveUp = () => reject(new Error('运行 Agent 的主机没有回应，这条消息没有发出')); });
  if (signal.aborted) giveUp();
  else signal.addEventListener('abort', giveUp, { once: true });
  try {
    return await Promise.race([given, call]);
  } finally {
    signal.removeEventListener('abort', giveUp);
    call.catch(() => undefined);
  }
}
