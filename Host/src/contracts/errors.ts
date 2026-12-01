/// What went wrong with a request, for clients to act on; the message is for people to read.
export const ERROR_CODES = ['not_found', 'invalid', 'busy', 'expired', 'unsupported', 'forbidden', 'conflict', 'unknown_method', 'internal'] as const;
export type ErrorCode = typeof ERROR_CODES[number];

/// What a caught value says, for a log or a message.
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/// An error a client can tell apart by its code. Anything else reaches clients as `internal`.
export class HostError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
