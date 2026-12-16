import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { LimitsRead, UsageLimits, UsageWindow } from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import { errorText } from '../../contracts/errors.ts';

/// Read again at most this often, as Claude Code's limits are: each read starts the CLI. A read
/// that fails waits as long before the next.
const FRESH_MS = 10 * 60_000;
/// It loads them from Google's servers: some 4 seconds on 2026-12-03.
const READ_TIMEOUT_MS = 90_000;

const QUOTA_FOLDER = 'antigravity-quota';
const QUOTA_MARK = '.orzen-antigravity-quota';

/// Recognize both marked folders and the layout used by an older Host on this machine.
export async function isAntigravityQuotaFolder(folder: string): Promise<boolean> {
  const acp = dirname(folder);
  if (basename(folder) !== QUOTA_FOLDER || basename(acp) !== 'acp') return false;
  const file = (path: string) => stat(path).then(info => info.isFile(), () => false);
  return await file(join(folder, QUOTA_MARK)) || await file(join(dirname(acp), 'host.sqlite'));
}

/// Antigravity's limits as its own CLI gives them: `agy -p /usage --output-format json`, its
/// headless mode running its own `/usage` command, which asks no model, spends no quota and keeps
/// no conversation (agy 1.5.19 and 1.5.23, 2026-12-03). Google's own servers are not asked by the
/// Host: the CLI does that itself, with its own sign-in. It runs in a folder of the Host's.
/// The last limits read are kept in the data directory, with when they were read: a read that
/// fails or times out leaves them, as Claude Code's and Codex's are left, and a restart has them.
export class AntigravityQuota {
  #command: string;
  #folder: string;
  #file: string;
  #environment: () => Promise<NodeJS.ProcessEnv>;
  #log: Log;
  /// The last limits read, null before any.
  #kept: UsageLimits | null = null;
  /// When a read last began, and the one going on.
  #tried = 0;
  #reading: Promise<UsageLimits | null> | null = null;
  #reader: () => Promise<UsageLimits | null>;

  /// `read` stands in for the CLI in tests.
  constructor(options: { command: string; dataDirectory: string; environment: () => Promise<NodeJS.ProcessEnv>; log: Log; read?: () => Promise<UsageLimits | null> }) {
    this.#command = options.command;
    this.#folder = join(options.dataDirectory, 'acp', QUOTA_FOLDER);
    this.#file = join(options.dataDirectory, 'acp', 'antigravity-limits.json');
    this.#environment = options.environment;
    this.#log = options.log;
    this.#reader = options.read ?? (() => this.#read());
    try {
      this.#kept = JSON.parse(readFileSync(this.#file, 'utf8')) as UsageLimits;
    } catch {
      // None read yet.
    }
  }

  /// The limits as last read; read again once they are ten minutes old, the kept ones answering
  /// meanwhile. With none kept, the first read is waited for; so is one asked `fresh`.
  limits(options?: LimitsRead): Promise<UsageLimits | null> {
    if (!this.#reading && (options?.fresh || Date.now() - this.#tried >= FRESH_MS)) {
      this.#tried = Date.now();
      this.#reading = this.#reader().then(read => {
        if (read) {
          this.#kept = read;
          this.#save(read);
        }
        return this.#kept;
      }).finally(() => { this.#reading = null; });
    }
    if (options?.fresh && this.#reading) return this.#reading;
    return this.#kept ? Promise.resolve(this.#kept) : this.#reading ?? Promise.resolve(null);
  }

  #save(limits: UsageLimits): void {
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      writeFileSync(this.#file, JSON.stringify(limits));
    } catch (error) {
      this.#log('antigravity.quota.save.failed', { error: errorText(error) });
    }
  }

  async #read(): Promise<UsageLimits | null> {
    try {
      mkdirSync(this.#folder, { recursive: true });
      writeFileSync(join(this.#folder, QUOTA_MARK), '');
      const env = { ...(await this.#environment()), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
      const output = await new Promise<string>((resolve, reject) => {
        execFile(this.#command, ['-p', '/usage', '--output-format', 'json'], { cwd: this.#folder, env, timeout: READ_TIMEOUT_MS }, (error, stdout, stderr) => {
          if (error) reject(new Error(`agy 退出了：${lastLines(stderr || stdout) || error.message}`));
          else resolve(stdout);
        });
      });
      const limits = parseUsage(JSON.parse(output), new Date());
      if (!limits) throw new Error(`没有读到额度：${lastLines(output)}`);
      return limits;
    } catch (error) {
      this.#log('antigravity.quota.failed', { error: errorText(error) });
      return null;
    }
  }
}

interface UsageBucket { window?: string; remaining_fraction?: number; reset_time?: string }
interface UsageGroup { name?: string; buckets?: UsageBucket[] }

/// Its `/usage` as JSON: groups of models, each with its weekly and five-hour windows, what is left
/// of each and when it refreshes. Gemini's are the account's windows; every other group is labelled
/// Claude 与 GPT. A window that has not been used refreshes at no time it says (`1970-01-01T00:00:00Z`).
export function parseUsage(output: unknown, now: Date): UsageLimits | null {
  const command = (output as { command?: { name?: string; data?: { groups?: UsageGroup[] } } } | null)?.command;
  if (command?.name !== 'usage') return null;
  const windows: UsageWindow[] = [];
  for (const group of command.data?.groups ?? []) {
    const others = !/^gemini/i.test(group.name ?? '');
    for (const bucket of group.buckets ?? []) {
      const kind = bucket.window === 'weekly' ? 'week' : bucket.window === '5h' ? '5h' : null;
      if (!kind || typeof bucket.remaining_fraction !== 'number') continue;
      const label = kind === 'week' ? '每周' : '5 小时';
      const resets = bucket.reset_time ? Date.parse(bucket.reset_time) : NaN;
      windows.push({
        id: `${others ? 'others' : 'gemini'}-${kind}`,
        label: `${others ? 'Claude 与 GPT ' : ''}${label}`,
        usedPercent: Math.round((1 - bucket.remaining_fraction) * 10_000) / 100,
        resetsAt: resets > 0 ? new Date(resets).toISOString() : null,
        windowMinutes: kind === 'week' ? 10080 : 300,
        group: others ? 'non-gemini' : 'gemini',
        ...(others ? { model: `Claude 与 GPT ${label}` } : {})
      });
    }
  }
  // As many windows as the account has (a Starter one's Gemini group has a weekly one alone); the
  // Gemini ones first, then the others, the shorter window first in each.
  if (!windows.length) return null;
  windows.sort((left, right) => Number(Boolean(left.model)) - Number(Boolean(right.model)) || (left.windowMinutes ?? 0) - (right.windowMinutes ?? 0));
  return { account: null, plan: null, windows, checkedAt: now.toISOString() };
}

function lastLines(text: string): string {
  return text.split('\n').map(line => line.trim()).filter(Boolean).slice(-3).map(line => `「${line}」`).join(' ').slice(0, 300);
}
