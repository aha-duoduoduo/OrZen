import type { ResetOutcome, UsageLimits, UsageReset, UsageWindow } from '../../contracts/agents.ts';
import { resetLabel } from '../resets.ts';
import { reported } from '../windows.ts';
import type { CodexAppServer } from './client.ts';

/// The account's usage limits as Codex reports them. The latest snapshot of each limit, kept from
/// `account/rateLimits/updated`, says when a turn that ran into one can go on.
export class CodexLimits {
  #snapshots = new Map<string, Record<string, unknown>>();
  /// One idempotency key for each reset until Codex answers, so a retry redeems the same one.
  #claims = new Map<string, string>();
  /// The limits last read, with what the replies told since.
  #known: UsageLimits | null = null;

  /// Rolling updates are sparse: present fields replace the previous ones.
  remember(snapshot: Record<string, unknown>): void {
    const key = String(snapshot.limitId ?? 'codex');
    const previous = this.#snapshots.get(key) ?? {};
    const present = Object.fromEntries(Object.entries(snapshot).filter(([, value]) => value !== null && value !== undefined));
    this.#snapshots.set(key, { ...previous, ...present });
  }

  /// An update that came with a model's reply, into what was read: the limits as they are now, or
  /// null when it changes nothing of them.
  report(snapshot: Record<string, any>): UsageLimits | null {
    this.remember(snapshot);
    const next = this.#known && withUpdate(this.#known, snapshot);
    if (next) this.#known = next;
    return next;
  }

  /// The plan's windows, read now, and whose they are.
  async read(server: CodexAppServer): Promise<UsageLimits | null> {
    const response = await server.request('account/rateLimits/read', {});
    const snapshot = response.rateLimitsByLimitId?.codex ?? response.rateLimits;
    if (!snapshot) return null;
    const windows = WINDOW_IDS.flatMap(id => {
      const window = snapshot[id];
      return window && typeof window.usedPercent === 'number' ? [usageWindow(id, window)] : [];
    });
    return this.#known = {
      account: await account(server), plan: snapshot.planType ?? null, windows,
      credits: credits(snapshot.credits), resets: codexResets(response.rateLimitResetCredits, windows),
      checkedAt: new Date().toISOString()
    };
  }

  /// Redeems a reset credit; `next` lets Codex choose, when it did not list them.
  async consume(server: CodexAppServer, reset: string): Promise<ResetOutcome> {
    let idempotencyKey = this.#claims.get(reset);
    if (!idempotencyKey) this.#claims.set(reset, idempotencyKey = crypto.randomUUID());
    const response = await server.request('account/rateLimitResetCredit/consume', { idempotencyKey, ...(reset === NEXT ? {} : { creditId: reset }) });
    this.#claims.delete(reset);
    this.#snapshots.clear();
    return response.outcome as ResetOutcome;
  }

  /// When the limit a turn ran into lifts, from the snapshots kept, or read now when none came yet.
  async resetAt(server: CodexAppServer): Promise<string | null> {
    if (!this.#snapshots.size) {
      const response = await server.request('account/rateLimits/read', {});
      for (const snapshot of Object.values(response.rateLimitsByLimitId ?? {})) this.remember(snapshot as Record<string, unknown>);
      if (response.rateLimits) this.remember(response.rateLimits);
    }
    return resetTime([...this.#snapshots.values()]);
  }
}

const WINDOW_IDS = ['primary', 'secondary'] as const;

function usageWindow(id: string, window: Record<string, any>): UsageWindow {
  const minutes = typeof window.windowDurationMins === 'number' ? window.windowDurationMins : null;
  return {
    id, label: windowLabel(minutes), usedPercent: window.usedPercent, windowMinutes: minutes,
    resetsAt: typeof window.resetsAt === 'number' ? new Date(window.resetsAt * 1000).toISOString() : null
  };
}

/// The limits with what an update has of them (`account/rateLimits/updated`: the main limit's
/// windows, in percent, and credits), the rest as they were; null when it changes nothing. What it
/// leaves null it does not know.
export function withUpdate(limits: UsageLimits, snapshot: Record<string, any>, now = new Date()): UsageLimits | null {
  if (snapshot.limitId && snapshot.limitId !== 'codex') return null;
  const windows = WINDOW_IDS.flatMap(id => {
    const known = limits.windows.find(window => window.id === id);
    const told = snapshot[id];
    if (typeof told?.usedPercent !== 'number') return known ? [known] : [];
    return [known ? reported(known, told.usedPercent, told.resetsAt, now) : { ...usageWindow(id, told), checkedAt: now.toISOString() }];
  });
  const left = snapshot.credits ? credits(snapshot.credits) : limits.credits ?? null;
  const changed = windows.length !== limits.windows.length || windows.some((window, index) => window !== limits.windows[index])
    || left?.balance !== limits.credits?.balance || left?.unlimited !== limits.credits?.unlimited;
  return changed ? { ...limits, windows, credits: left } : null;
}

/// When a used-up usage window resets: the latest reset among full windows of the main Codex
/// limit, or null when one of them has no reset time.
export function resetTime(snapshots: Record<string, any>[]): string | null {
  const windows = snapshots
    .filter(snapshot => !snapshot.limitId || snapshot.limitId === 'codex')
    .flatMap(snapshot => [snapshot.primary, snapshot.secondary])
    .filter(window => window && Number(window.usedPercent) >= 100);
  if (!windows.length || windows.some(window => typeof window.resetsAt !== 'number')) return null;
  return new Date(Math.max(...windows.map(window => window.resetsAt as number)) * 1000).toISOString();
}

/// What `consume` takes for a credit Codex picks itself.
const NEXT = 'next';

/// Credits to go on with once the windows are used up, when the account has them.
export function credits(snapshot: Record<string, any> | null | undefined): UsageLimits['credits'] {
  if (!snapshot || !(snapshot.hasCredits || snapshot.unlimited)) return null;
  const balance = Number(snapshot.balance);
  return { balance: snapshot.balance != null && Number.isFinite(balance) ? balance : null, unlimited: snapshot.unlimited === true };
}

/// The reset credits that can be used, the soonest to expire first; each empties both windows.
/// Codex may list fewer than it counts: the rest are one entry it picks from.
export function codexResets(summary: Record<string, any> | null | undefined, windows: UsageWindow[] = []): UsageReset[] {
  if (!summary || !(summary.availableCount > 0)) return [];
  const listed = (Array.isArray(summary.credits) ? summary.credits : [])
    .filter((credit: any) => credit?.status === 'available' && typeof credit.id === 'string')
    .map((credit: any): UsageReset => ({
      id: credit.id, label: resetLabel(['primary', 'secondary'], windows), count: 1, clears: ['primary', 'secondary'],
      expiresAt: typeof credit.expiresAt === 'number' ? new Date(credit.expiresAt * 1000).toISOString() : null
    }))
    .sort((a: UsageReset, b: UsageReset) => (a.expiresAt ?? '9') < (b.expiresAt ?? '9') ? -1 : 1);
  const rest = summary.availableCount - listed.length;
  return rest > 0 ? [...listed, { id: NEXT, label: resetLabel(['primary', 'secondary'], windows), count: rest, clears: ['primary', 'secondary'], expiresAt: null }] : listed;
}

/// A workspace has limits of its own, so its id comes before the address.
async function account(server: CodexAppServer): Promise<UsageLimits['account']> {
  try {
    const response = await server.request('account/read', { refreshToken: false });
    const email = typeof response.account?.email === 'string' ? response.account.email : null;
    const id = response.workspaceRouting?.chatgptAccountId ?? email;
    return typeof id === 'string' && id ? { id, label: email } : null;
  } catch {
    return null;
  }
}

function windowLabel(minutes: number | null): string {
  if (minutes === null) return '额度';
  if (minutes >= 43_200) return '每月';
  if (minutes >= 10_080) return '每周';
  return `${Math.round(minutes / 60)}小时`;
}
