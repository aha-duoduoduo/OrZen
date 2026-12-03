import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import type { UsageLimits, UsageWindow } from '../../contracts/agents.ts';
import type { Log } from '../../contracts/extensions.ts';
import { errorText } from '../../contracts/errors.ts';
import { Tmux } from '../tmux.ts';
import { findProgram } from '../program.ts';

/// Read again at most this often, as Claude Code's limits are: each read starts the CLI. A read
/// that fails waits as long before the next.
const FRESH_MS = 10 * 60_000;
/// Its summary loads from Google's servers, which took some 30 seconds on 2026-11-27.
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

/// Antigravity's limits as its own CLI shows them: its interactive interface, in a terminal of the
/// Host's, asked `/quota`, the screen read. No protocol or command offers them (agy 1.5.17), and
/// Google's own servers are not asked by the Host: the CLI does that itself, with its own sign-in.
/// It runs in a folder of the Host's, trusted once, and is closed as soon as the screen is read.
/// The last limits read are kept in the data directory, with when they were read: a read that
/// fails or times out leaves them, as Claude Code's and Codex's are left, and a restart has them.
export class AntigravityQuota {
  #command: string;
  #folder: string;
  #session: string;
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
    // Each Host's own: two on one machine (a test's beside the user's) do not close each other's.
    this.#session = `quota-${createHash('sha256').update(this.#folder).digest('hex').slice(0, 8)}`;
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
  /// meanwhile. With none kept, the first read is waited for.
  limits(): Promise<UsageLimits | null> {
    if (!this.#reading && Date.now() - this.#tried >= FRESH_MS) {
      this.#tried = Date.now();
      this.#reading = this.#reader().then(read => {
        if (read) {
          this.#kept = read;
          this.#save(read);
        }
        return this.#kept;
      }).finally(() => { this.#reading = null; });
    }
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
    const environment = await this.#environment();
    const path = await findProgram('tmux', ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'], { environment: async () => environment });
    if (!path) {
      this.#log('antigravity.quota.failed', { error: '没有 tmux' });
      return null;
    }
    const tmux = new Tmux(path, 'orzen-antigravity');
    mkdirSync(this.#folder, { recursive: true });
    writeFileSync(join(this.#folder, QUOTA_MARK), '');
    await tmux.kill(this.#session);
    const env = Object.fromEntries(Object.entries({ ...environment, AGY_CLI_DISABLE_AUTO_UPDATE: 'true', TERM: 'xterm-256color' })
      .filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    try {
      await tmux.start(this.#session, { cwd: this.#folder, cols: 120, rows: 60, env, command: [this.#command] });
      const deadline = Date.now() + READ_TIMEOUT_MS;
      let askedAt = 0;
      while (Date.now() < deadline) {
        await pause(500);
        if (await tmux.exited(this.#session)) throw new Error(`agy 退出了：${lastLines(await tmux.capture(this.#session))}`);
        const screen = await tmux.capture(this.#session);
        // Its own folder, which holds nothing: trusted the first time it is asked.
        if (/Do you trust the contents of this project/.test(screen)) {
          await tmux.keys(this.#session, 'Enter');
          continue;
        }
        const limits = askedAt ? parseQuota(screen, new Date()) : null;
        if (limits) return limits;
        // The panel opened is loading; asked a moment ago, it may be about to open.
        if (askedAt && (screen.includes('Models & Quota') || Date.now() - askedAt < 8_000)) continue;
        if (!askedAt && !promptReady(screen)) continue;
        // Whatever is open instead (a notice, a menu, an earlier try) is closed first.
        if (askedAt) await tmux.keys(this.#session, 'Escape');
        if (await this.#ask(tmux)) askedAt = Date.now();
      }
      throw new Error(`没有读到额度：${lastLines(await tmux.capture(this.#session))}`);
    } catch (error) {
      this.#log('antigravity.quota.failed', { error: errorText(error) });
      return null;
    } finally {
      await tmux.kill(this.#session);
    }
  }

  /// Types `/quota` a key at a time into an emptied prompt, and presses Enter once the prompt holds
  /// it and its command menu has the quota command chosen: keys sent before its menu took them
  /// are not lost to a command never sent. False, with the prompt emptied, when it did not take them.
  async #ask(tmux: Tmux): Promise<boolean> {
    await tmux.keys(this.#session, 'C-u');
    for (const key of '/quota') {
      await tmux.keys(this.#session, '-l', key);
      await pause(60);
    }
    for (let waited = 0; waited < 3_000; waited += 250) {
      await pause(250);
      if (quotaChosen(await tmux.capture(this.#session))) {
        await tmux.keys(this.#session, 'Enter');
        return true;
      }
    }
    await tmux.keys(this.#session, 'C-u');
    return false;
  }
}

/// Its prompt is up and takes keys: the hint under it, or the mode and model it shows (agy 1.5.17
/// showed no hint). The model alone is not enough, nor a mode before it: in its default mode the
/// line is `Gemini 4 Neon · high`, with no `·` before the model (2026-12-03).
export function promptReady(screen: string): boolean {
  return /\? for shortcuts/.test(screen) || /·\s*(Gemini|Claude|GPT|Orchestrator)/.test(screen);
}

/// The prompt holds `/quota` and its command menu has a quota command chosen: `/usage (quota)`
/// in agy 1.5.19, `/quota` itself before.
export function quotaChosen(screen: string): boolean {
  const lines = screen.split('\n').map(line => line.trim());
  const prompt = lines.findIndex(line => /^>\s*\/quota$/.test(line));
  return prompt >= 0 && lines.slice(prompt + 1).some(line => /^>\s*\/\S+.*quota/i.test(line));
}

const pause = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds));

/// The `/quota` screen: the account, then each group of models with its weekly and five-hour
/// windows, what is left of each and when it refreshes. Gemini's are the account's windows; the
/// other group's are named by it.
export function parseQuota(screen: string, now: Date): UsageLimits | null {
  const lines = screen.split('\n').map(line => line.trim());
  const start = lines.findIndex(line => line.includes('Models & Quota'));
  // Its summary comes from Google's servers after the panel opens.
  if (start < 0 || lines.slice(start).some(line => /Loading quota/i.test(line))) return null;
  const account = lines.slice(start).find(line => line.startsWith('Account:'))?.slice('Account:'.length).trim() || null;
  const windows: UsageWindow[] = [];
  let group: 'gemini' | 'others' | null = null;
  for (let index = start; index < lines.length; index++) {
    const line = lines[index]!;
    if (/^GEMINI MODELS/i.test(line)) group = 'gemini';
    else if (/^CLAUDE AND GPT MODELS/i.test(line)) group = 'others';
    const kind = /^Weekly Limit Remaining/i.test(line) ? 'week' : /^Five Hour Limit Remaining/i.test(line) ? '5h' : null;
    if (!group || !kind) continue;
    const left = Number(/([\d.]+)%/.exec(lines[index + 1] ?? '')?.[1]);
    if (!Number.isFinite(left)) return null;
    const minutes = kind === 'week' ? 10080 : 300;
    const others = group === 'others';
    windows.push({
      id: `${group}-${kind}`,
      label: `${others ? 'Claude 与 GPT ' : ''}${kind === 'week' ? '每周' : '5 小时'}`,
      usedPercent: Math.round((100 - left) * 100) / 100,
      resetsAt: refreshes(lines[index + 2] ?? '', now),
      windowMinutes: minutes,
      ...(others ? { model: `Claude 与 GPT ${kind === 'week' ? '每周' : '5 小时'}` } : {})
    });
  }
  // As many windows as the account has (a Starter one's Gemini group has a weekly one alone); the
  // shorter first, as the others list theirs.
  if (!windows.length) return null;
  windows.sort((left, right) => Number(Boolean(left.model)) - Number(Boolean(right.model)) || (left.windowMinutes ?? 0) - (right.windowMinutes ?? 0));
  return { account: account ? { id: account, label: account } : null, plan: null, windows, checkedAt: now.toISOString() };
}

/// "Refreshes in 6d 23h 24m": when; "Quota available" and the like say nothing of it.
function refreshes(line: string, now: Date): string | null {
  const match = /Refreshes in\s+(.*)$/i.exec(line);
  if (!match) return null;
  let minutes = 0;
  for (const [, amount, unit] of match[1]!.matchAll(/(\d+)\s*([dhm])/g)) minutes += Number(amount) * (unit === 'd' ? 1440 : unit === 'h' ? 60 : 1);
  return minutes ? new Date(now.getTime() + minutes * 60_000).toISOString() : null;
}

/// The screen's last lines, each in brackets: a line `>` is the prompt, empty.
function lastLines(screen: string): string {
  return screen.split('\n').map(line => line.trim().replace(/─{3,}/g, '───')).filter(Boolean).slice(-3).map(line => `「${line}」`).join(' ').slice(0, 300);
}
