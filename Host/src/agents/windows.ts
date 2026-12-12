import type { UsageWindow } from '../contracts/agents.ts';

/// The same reset is told to the second one time and the next rounded (Claude Code), or counted
/// from now (Codex): two this near are one.
const SAME_RESET_MS = 60_000;
/// A reply rounds down where a read rounds up: 62 from one as the other says 63 (Claude Code 2.1.345,
/// 2026-12-13). Within a window use only grows, so a figure this little lower is the same one.
const ROUNDING = 1;

/// A window with the numbers a model's reply told of it: how full, in percent, and when it resets,
/// in seconds. The window itself when they are what was known.
export function reported(window: UsageWindow, usedPercent: number, resetsAt: number | null | undefined, now = new Date()): UsageWindow {
  const reset = typeof resetsAt === 'number' && resetsAt > 0 ? resetsAt * 1000 : null;
  const same = reset === null || (window.resetsAt !== null && Math.abs(Date.parse(window.resetsAt) - reset) < SAME_RESET_MS);
  if (same && usedPercent <= window.usedPercent && window.usedPercent - usedPercent <= ROUNDING) return window;
  return { ...window, usedPercent, resetsAt: same ? window.resetsAt : new Date(reset).toISOString(), checkedAt: now.toISOString() };
}
