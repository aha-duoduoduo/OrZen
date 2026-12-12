import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ResetOutcome, UsageLimits, UsageReset, UsageWindow } from '../../contracts/agents.ts';
import { errorText } from '../../contracts/errors.ts';
import type { Log } from '../../contracts/extensions.ts';
import { resetLabel } from '../resets.ts';
import { reported } from '../windows.ts';
import { parseObject } from '../jsonl.ts';

const API = 'https://api.anthropic.com';
/// Claude's program of resets, as its usage endpoint and claim name it.
const PROGRAM = 'cedar_ember';
const REQUEST_MS = 20_000;
/// How long to leave the usage endpoint after it says too many, when it does not say how long.
const RESETS_BACKOFF_MS = 5 * 60_000;
/// Where the last answer about resets is kept, in the Host's data directory.
const RESETS_FILE = 'claude-resets.json';
/// Resets are given and used seldom: the answer kept is asked again after a day, and at once
/// after one is used.
const RESETS_FRESH_MS = 24 * 60 * 60_000;
/// The window a model's own weekly limit is counted in, as resets and events name it.
const MODEL_WINDOW = 'seven_day_overage_included';

const WINDOWS: Record<string, { label: string; minutes: number }> = {
  five_hour: { label: '5 小时', minutes: 300 },
  seven_day: { label: '每周', minutes: 10_080 },
  seven_day_opus: { label: '每周（Opus）', minutes: 10_080 },
  seven_day_sonnet: { label: '每周（Sonnet）', minutes: 10_080 }
};

/// What `/usage` reads (the SDK's `usage_EXPERIMENTAL…`): its fields as Claude Code 2.1.318 sends
/// them, some ahead of the SDK's types.
export interface PlanUsage {
  subscription_type: string | null;
  rate_limits_available: boolean;
  rate_limits: Record<string, any> | null;
}

/// The plan's windows, a model's own weekly windows (Fable's), and what extra usage has spent.
export function planLimits(usage: PlanUsage): Pick<UsageLimits, 'plan' | 'windows' | 'extraUsage'> | null {
  const limits = usage.rate_limits;
  if (!usage.rate_limits_available || !limits) return null;
  const windows: UsageWindow[] = Object.entries(WINDOWS).flatMap(([id, known]) => {
    const window = limits[id];
    return window && typeof window.utilization === 'number'
      ? [{ id, label: known.label, usedPercent: window.utilization, resetsAt: window.resets_at ?? null, windowMinutes: known.minutes }]
      : [];
  });
  for (const window of Array.isArray(limits.model_scoped) ? limits.model_scoped : []) {
    if (typeof window?.display_name !== 'string' || typeof window.utilization !== 'number') continue;
    windows.push({
      id: modelWindowId(window.display_name), label: `${window.display_name} 每周`, usedPercent: window.utilization,
      resetsAt: window.resets_at ?? null, windowMinutes: 10_080, model: window.display_name
    });
  }
  return { plan: usage.subscription_type ?? null, windows, extraUsage: extraUsage(limits) };
}

function modelWindowId(name: string): string {
  return `model:${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
}

/// What a running session reports of the plan's windows (`rate_limit_event`): each with how full it
/// is, 0 to 1, and when it resets. `unifiedWindows`, not in the SDK's types, comes with every
/// report (Claude Code 2.1.345, 2026-12-13: `0.62` while `/usage` said 62); `utilization` beside it
/// only near a limit, for the one window that is about, a model's own among them.
export interface RateLimitReport {
  rateLimitType?: string;
  utilization?: number;
  resetsAt?: number;
  unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number } | undefined>;
}

/// The limits with the windows a report tells of as it says, the rest as they were; null when it
/// tells nothing new.
export function withReport(limits: UsageLimits, report: RateLimitReport, now = new Date()): UsageLimits | null {
  const told = new Map(Object.entries(report.unifiedWindows ?? {}));
  if (report.rateLimitType && typeof report.utilization === 'number') told.set(report.rateLimitType, report);
  const order = Object.keys(WINDOWS);
  let windows = limits.windows;
  for (const [type, window] of told) {
    if (typeof window?.utilization !== 'number') continue;
    const known = type === MODEL_WINDOW ? windows.find(entry => entry.model) : windows.find(entry => entry.id === type);
    // One not in use was not in what was read: it is the plan's, and starts now.
    const started = WINDOWS[type];
    if (!known && !started) continue;
    const next = reported(known ?? { id: type, label: started!.label, usedPercent: 0, resetsAt: null, windowMinutes: started!.minutes },
      Math.round(window.utilization * 1000) / 10, window.resetsAt, now);
    if (next === known) continue;
    windows = known ? windows.map(entry => entry === known ? next : entry)
      : [...windows, next].sort((one, other) => place(order, one.id) - place(order, other.id));
  }
  return windows === limits.windows ? null : { ...limits, windows };
}

function place(order: string[], id: string): number {
  return order.includes(id) ? order.indexOf(id) : order.length;
}

/// Spend past the plan, from `spend` (amounts in minor units with their exponent) or, from a CLI
/// before it, `extra_usage` (cents); null while it is off.
export function extraUsage(limits: Record<string, any>): UsageLimits['extraUsage'] {
  const spend = limits.spend;
  if (spend?.enabled && typeof spend.used?.amount_minor === 'number' && typeof spend.used.currency === 'string') {
    const amount = (money: any) => typeof money?.amount_minor === 'number' ? money.amount_minor / 10 ** (money.exponent ?? 2) : null;
    return { used: amount(spend.used)!, limit: amount(spend.limit), currency: spend.used.currency };
  }
  const extra = limits.extra_usage;
  if (extra?.is_enabled && typeof extra.used_credits === 'number') {
    const scale = 10 ** (typeof extra.decimal_places === 'number' ? extra.decimal_places : 2);
    return { used: extra.used_credits / scale, limit: typeof extra.monthly_limit === 'number' ? extra.monthly_limit / scale : null, currency: extra.currency ?? 'USD' };
  }
  return null;
}

/// The resets the account was given that can be used now, the one Claude would take next first;
/// what each clears by the windows' ids, a model's window by `windows`.
export function claudeResets(block: any, windows: UsageWindow[], now = Date.now()): UsageReset[] {
  if (!block?.eligible || !Array.isArray(block.grants)) return [];
  const model = windows.find(window => window.model)?.id;
  const resets = block.grants.flatMap((grant: any): UsageReset[] => {
    if (typeof grant?.id !== 'string' || grant.paused || grant.usable_now === false || !(grant.resets_left > 0)) return [];
    if (grant.ends_at && !(Date.parse(grant.ends_at) > now)) return [];
    const clears = (Array.isArray(grant.clears) ? grant.clears : []).map((id: string) => id === MODEL_WINDOW && model ? model : id);
    return [{ id: grant.id, label: resetLabel(clears, windows), count: grant.resets_left, clears, expiresAt: grant.ends_at ?? null }];
  });
  return resets.sort((a: UsageReset, b: UsageReset) => Number(b.id === block.next_grant_id) - Number(a.id === block.next_grant_id));
}

export interface ClaudeAccountOptions {
  environment: () => Promise<NodeJS.ProcessEnv>;
  version: () => Promise<string | null>;
  /// The Host's data directory, where the last answer about resets is kept.
  dataDirectory: string;
  log: Log;
  /// The sign-in's token, when not where Claude Code keeps it (tests).
  token?: () => Promise<string | null>;
}

/// The claude.ai sign-in Claude Code keeps, read where it keeps it, and the organization it is in.
/// Its resets are asked for once a day, after one is used, and when the user asks (`query`); the
/// answer is kept on disk and shown in between.
export class ClaudeAccount {
  #options: ClaudeAccountOptions;
  /// One request id for each reset until Claude answers, so a retry claims the same reset.
  #claims = new Map<string, string>();
  #saved: Promise<{ at: string; block: any } | null> | null = null;
  #waitUntil = 0;
  #querying: Promise<void> | null = null;

  constructor(options: ClaudeAccountOptions) {
    this.#options = options;
  }

  /// The resets as last asked, and when, asked again first when that was over a day ago; a failed
  /// ask keeps the last answer. `ask` false only gives the last answer.
  async resets(windows: UsageWindow[], { ask = true } = {}): Promise<{ resets: UsageReset[]; checkedAt: string | null }> {
    let saved = await this.#load();
    if (ask && (!saved || Date.now() - Date.parse(saved.at) >= RESETS_FRESH_MS)) {
      await this.query().catch(error => this.#options.log('claude.resets.failed', { error: errorText(error) }));
      saved = await this.#load();
    }
    return { resets: claudeResets(saved?.block, windows), checkedAt: saved?.at ?? null };
  }

  /// Asks the usage endpoint for the resets now and keeps the answer; asks running together share
  /// one request.
  query(): Promise<void> {
    this.#querying ??= this.#ask().finally(() => { this.#querying = null; });
    return this.#querying;
  }

  async #ask(): Promise<void> {
    if (Date.now() < this.#waitUntil) throw new Error(`Claude 限制了查询次数，${minutes(this.#waitUntil)} 分钟后再试`);
    const token = await this.#token();
    if (!token) throw new Error('请重新登录 Claude Code');
    const response = await this.#request(`/api/oauth/usage?${PROGRAM}=1&skip_spend=1`, token);
    if (response.status === 429) {
      const after = Number(response.headers.get('retry-after'));
      this.#waitUntil = Date.now() + (after > 0 ? after * 1000 : RESETS_BACKOFF_MS);
      throw new Error(`Claude 限制了查询次数，${minutes(this.#waitUntil)} 分钟后再试`);
    }
    if (response.status === 401 || response.status === 403) throw new Error('请重新登录 Claude Code');
    if (!response.ok) throw new Error(`Claude 没有给出重置（${response.status}）`);
    await this.#save({ at: new Date().toISOString(), block: (await response.json() as Record<string, unknown>)[PROGRAM] ?? null });
  }

  async #load(): Promise<{ at: string; block: any } | null> {
    this.#saved ??= readFile(join(this.#options.dataDirectory, RESETS_FILE), 'utf8').then(text => parseObject(text) as { at: string; block: any } | null, () => null);
    return this.#saved;
  }

  async #save(value: { at: string; block: any }): Promise<void> {
    this.#saved = Promise.resolve(value);
    const file = join(this.#options.dataDirectory, RESETS_FILE);
    await writeFile(`${file}.tmp`, JSON.stringify(value));
    await rename(`${file}.tmp`, file);
  }

  async claim(grant: string): Promise<ResetOutcome> {
    const token = await this.#token();
    const organization = await this.#organization();
    if (!token || !organization) throw new Error('请重新登录 Claude Code');
    let requestId = this.#claims.get(grant);
    if (!requestId) this.#claims.set(grant, requestId = crypto.randomUUID());
    const response = await this.#request(`/api/organizations/${encodeURIComponent(organization)}/reset_rate_limits`, token,
      { program: PROGRAM, grant_id: grant, request_id: requestId });
    if (response.status === 429) throw new Error('Claude 暂时限制了重置，稍后再试');
    if (response.status === 401 || response.status === 403) throw new Error('请重新登录 Claude Code');
    if (!response.ok) throw new Error(`Claude 没有完成重置（${response.status}）`);
    const { result } = await response.json() as { result?: string };
    // Unconfirmed, the same request id stays for the retry.
    if (result === 'unavailable' || !result) throw new Error('Claude 没有确认重置，稍后再试');
    this.#claims.delete(grant);
    // What is left is asked again; asked too soon, the one used comes off what was kept.
    if (result === 'reset') await this.query().catch(() => this.#spent(grant));
    if (result === 'cooldown') throw new Error('重置正在冷却，稍后再试');
    return ({ reset: 'reset', not_limited: 'nothingToReset', already_used: 'alreadyRedeemed', ineligible: 'noCredit' } as const)[result as 'reset'] ?? 'noCredit';
  }

  /// One use less of a reset, in the answer kept, without asking again.
  async #spent(grant: string): Promise<void> {
    const saved = await this.#load();
    const found = saved?.block?.grants?.find((entry: any) => entry?.id === grant);
    if (!saved || !found) return;
    found.resets_left = Math.max(0, (found.resets_left ?? 1) - 1);
    await this.#save(saved);
  }

  async #request(path: string, token: string, body?: unknown): Promise<Response> {
    const version = await this.#options.version();
    return fetch(new URL(path, API), {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'user-agent': `claude-cli/${version ?? '2.1.318'} (external, cli)`,
        ...(body ? { 'content-type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(REQUEST_MS)
    });
  }

  /// On a Mac in the keychain, named for its folder when that is not the default; elsewhere in
  /// `.credentials.json`.
  async #token(): Promise<string | null> {
    if (this.#options.token) return this.#options.token();
    const environment = await this.#options.environment();
    const folder = environment.CLAUDE_CONFIG_DIR;
    // None saved, or none that reads, is signing in again to the user.
    let saved: string;
    try {
      if (process.platform === 'darwin') {
        const service = `Claude Code-credentials${folder ? `-${createHash('sha256').update(folder).digest('hex').slice(0, 8)}` : ''}`;
        saved = (await promisify(execFile)('/usr/bin/security', ['find-generic-password', '-s', service, '-w'], { timeout: 10_000 })).stdout;
      } else {
        saved = await readFile(join(folder || join(homedir(), '.claude'), '.credentials.json'), 'utf8');
      }
    } catch {
      return null;
    }
    const token = parseObject(saved)?.claudeAiOauth?.accessToken;
    return typeof token === 'string' && token ? token : null;
  }

  async #organization(): Promise<string | null> {
    const folder = (await this.#options.environment()).CLAUDE_CONFIG_DIR;
    const config = JSON.parse(await readFile(join(folder || homedir(), '.claude.json'), 'utf8').catch(() => '{}'));
    const id = config?.oauthAccount?.organizationUuid;
    return typeof id === 'string' && id ? id : null;
  }
}

function minutes(until: number): number {
  return Math.max(1, Math.ceil((until - Date.now()) / 60_000));
}
