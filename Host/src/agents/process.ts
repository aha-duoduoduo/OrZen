import type { AgentEvent } from '../contracts/agents.ts';
import type { ModelUsage } from '../contracts/records.ts';

/// What a session says when its agent's process ends: the turn it ran fails, or counts as stopped
/// when the user stopped it, and the session ends. `reason`: why, where the agent's process said.
export function exitEvents(agent: string, code: number | null, turn: { running: boolean; stopped?: boolean; reason?: string | null; usage?: ModelUsage[] | null }): AgentEvent[] {
  const ended: AgentEvent = { type: 'ended', error: turn.stopped ? null : turn.reason ?? (code ? `退出码 ${code}` : null) };
  if (!turn.running) return [ended];
  return [{
    type: 'turnEnded', status: turn.stopped ? 'interrupted' : 'failed', usage: turn.usage ?? null, durationMs: null,
    failure: turn.stopped ? null : { class: 'transport', message: turn.reason ?? `${agent} 已退出（${code ?? '信号'}）` }
  }, ended];
}

/// A word for a POSIX shell, taken as it is.
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

export function withTimeout<T>(promise: Promise<T>, milliseconds: number, message = '超时'): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), milliseconds);
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); }
    );
  });
}
