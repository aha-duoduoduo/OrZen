/// What is kept of a borrowed session for the conversation: the machine its native session is on,
/// and what the agent there keeps.
export interface BorrowedState {
  lender: string;
  state: unknown;
}

export function borrowedState(state: unknown): BorrowedState | null {
  return state && typeof state === 'object' && typeof (state as BorrowedState).lender === 'string' && 'state' in state ? state as BorrowedState : null;
}
