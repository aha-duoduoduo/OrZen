import { execFile, type ChildProcess } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Log } from '../contracts/extensions.ts';
import { stopProcess } from '../contracts/line-process.ts';

/// How long a process left over from the last Host has to end once asked, before it is killed.
const LEFTOVER_GRACE_MS = 3_000;
const STOP_GRACE_MS = 1_000;

/// The processes of this Host's agents, each noted in a file of its own named by its process ID,
/// so that a Host which was killed leaves the next one a list of what it ran. An agent does not
/// end with its Host: Claude Code goes on with its turn for minutes (2026-12-12), while the next
/// Host resumes the same session in a process of its own, and both do the work.
export class AgentProcesses {
  #folder: string;
  #log: Log;
  #running = new Map<ChildProcess, string>();

  constructor(folder: string, log: Log) {
    this.#folder = folder;
    this.#log = log;
  }

  /// Notes a process that just started, until it exits.
  track(agent: string, child: ChildProcess): void {
    const { pid } = child;
    if (pid === undefined) return;
    this.#running.set(child, agent);
    const file = join(this.#folder, String(pid));
    child.once('exit', () => {
      this.#running.delete(child);
      rmSync(file, { force: true });
    });
    void startOf(pid).then(start => {
      if (!start || !this.#running.has(child)) return;
      mkdirSync(this.#folder, { recursive: true });
      writeFileSync(file, JSON.stringify({ agent, start }));
    }).catch(error => this.#log('agent.process.note.failed', { agent, error: String(error) }));
  }

  /// Ends what the last Host's agents left running: the processes it noted that are still the same
  /// ones, by when they started, as their numbers may be others' by now.
  async endLeftovers(): Promise<void> {
    const own = new Set([...this.#running.keys()].map(child => child.pid));
    await Promise.all(notes(this.#folder).filter(pid => !own.has(pid)).map(async pid => {
      const file = join(this.#folder, String(pid));
      try {
        const { agent, start } = JSON.parse(readFileSync(file, 'utf8')) as { agent: string; start: string };
        if (start === await startOf(pid)) {
          const began = Date.now();
          if (signal(pid, 'SIGTERM') && !await gone(pid, LEFTOVER_GRACE_MS)) {
            signal(pid, 'SIGKILL');
            await gone(pid, LEFTOVER_GRACE_MS);
          }
          this.#log('agent.leftover.ended', { agent, pid, ms: Date.now() - began });
        }
      } catch (error) {
        this.#log('agent.leftover.failed', { pid, error: String(error) });
      }
      rmSync(file, { force: true });
    }));
  }

  /// Ends every one still running, as the Host itself ends.
  async stop(): Promise<void> {
    await Promise.all([...this.#running].map(([child, agent]) => {
      this.#log('agent.process.stopped', { agent, pid: child.pid });
      return stopProcess(child, { terminate: true, graceMs: STOP_GRACE_MS });
    }));
  }
}

/// The process `run` starts before it returns, for a library that starts one and keeps it to itself.
export function startedBy<T>(run: () => T): { result: T; child: ChildProcess | null } {
  let child: ChildProcess | null = null;
  const note = (message: unknown) => { child = (message as { process: ChildProcess }).process; };
  subscribe('child_process', note);
  try {
    return { result: run(), child };
  } finally {
    unsubscribe('child_process', note);
  }
}

/// Resolves once a process has ended, or could not start.
export function ended(child: ChildProcess): Promise<unknown> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => child.once('exit', resolve).once('error', resolve));
}

function notes(folder: string): number[] {
  try {
    return readdirSync(folder).map(Number).filter(Number.isInteger);
  } catch {
    return [];
  }
}

/// When a process started, as this system puts it; null when there is none. A process ID and this
/// name one process, whatever its program became.
async function startOf(pid: number): Promise<string | null> {
  if (process.platform === 'linux') {
    const [stat, boot] = await Promise.all([
      readFile(`/proc/${pid}/stat`, 'utf8').catch(() => null), readFile('/proc/sys/kernel/random/boot_id', 'utf8').catch(() => '')
    ]);
    // Field 22, in clock ticks since the system started; the second, the program's name in
    // brackets, may hold spaces and brackets itself.
    return stat && `${boot.trim()} ${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`;
  }
  return new Promise(resolve => execFile('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { env: { LC_ALL: 'C', TZ: 'UTC' } },
    (error, stdout) => resolve(error ? null : stdout.trim() || null)));
}

function signal(pid: number, name: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(pid, name);
  } catch {
    return false;
  }
}

async function gone(pid: number, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  while (signal(pid, 0)) {
    if (Date.now() > deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return true;
}
