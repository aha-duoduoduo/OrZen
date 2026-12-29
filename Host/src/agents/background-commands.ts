import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { access } from 'node:fs/promises';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync, type WriteStream } from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackgroundCommand, CommandNote } from '../contracts/commands.ts';
import { WorkLeft } from '../contracts/errors.ts';

export interface BackgroundLimits {
  moveAfterMs: number;
  /// How long in the background without new output before the agent is first asked to look; each
  /// later check waits twice as long as the one before.
  firstCheckMs: number;
  /// How long in the background without new output before the command is stopped.
  stopSilentMs: number;
  pollMs: number;
  maxOutputBytes: number;
}

const DEFAULT_LIMITS: BackgroundLimits = {
  moveAfterMs: 120_000, firstCheckMs: 10 * 60_000, stopSilentMs: 2 * 60 * 60_000, pollMs: 60_000, maxOutputBytes: 5 * 1024 ** 3
};

export const MISTAKEN_TIMEOUT = 10_000;
const EXIT_STDIO_GRACE_MS = 100;
const GROUP_END_MS = 3_000;
const MESSAGE_MOVE_AFTER_MS = 10_000;
const TAIL_CHARACTERS = 2_000;

interface Shell {
  shell: string;
  args: string[];
  commandTransport?: 'stdin' | 'argument' | string;
}

interface RunOptions {
  onData(data: Buffer): void;
  signal?: AbortSignal;
  timeout?: number;
  env?: NodeJS.ProcessEnv;
  /// The command as the agent gave it, where what runs is a script around it.
  given?: string;
  /// Asked to run in the background: the call returns at once.
  background?: boolean;
  /// How long the call waits before it goes on in the background, up to `moveAfterMs`.
  waitMs?: number;
}

interface RunResult {
  exitCode: number;
  moved?: MovedCommand;
  /// Not started: the same command already runs in the background.
  already?: BackgroundCommand;
  /// A sleep ended early for a message: what the command had after it did not run, or not to its end.
  cutShort?: true;
}

export interface MovedCommand extends BackgroundCommand {
  forMessage?: boolean;
  asked?: boolean;
}

interface Job extends MovedCommand {
  child: ChildProcess;
  log: WriteStream;
  bytes: number;
  lastOutputAt: number;
  checks: number;
  moved: boolean;
  stopped: string | null;
  tail: string;
  limit: NodeJS.Timeout | null;
  shellExit: number | null;
  toBackground: (() => void) | null;
  over: () => void;
  dropped: boolean;
  ending?: true;
}

/// Runs an agent's commands so that none holds it up for long: one still running after
/// `moveAfterMs` goes on in the background and the tool call returns. The agent is told when it
/// ends, and asked to look if it stays silent; nothing here decides that it is stuck, except that
/// a command silent for `stopSilentMs` is stopped. A command in the background ends when its whole
/// process group has: a shell killed on its own leaves what it started running, as a `pkill -f`
/// on the command's words does. Pi's own commands run through it inside Pi, those agents of other
/// machines run here through it in the Host (`remote/commands.ts`): it knows of neither.
export class BackgroundCommands {
  #limits: BackgroundLimits;
  #notify: (note: CommandNote) => void;
  #count: (running: BackgroundCommand[]) => void;
  #track: (child: ChildProcess) => () => void;
  #jobs = new Set<Job>();
  #next = 1;
  #directory: string | null = null;
  #kept: string | null;
  #poll: NodeJS.Timeout | null = null;
  #closing = false;

  /// `directory` keeps the output of what ran in the background; without it the output goes as this closes.
  /// `track` hears of every process group started, and by what it returns that it has ended.
  constructor(options: { limits?: Partial<BackgroundLimits>; directory?: string; notify(note: CommandNote): void; count(running: BackgroundCommand[]): void; track?(child: ChildProcess): () => void }) {
    this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.#notify = options.notify;
    this.#count = options.count;
    this.#track = options.track ?? (() => () => undefined);
    this.#kept = options.directory ?? null;
    if (!open.size) process.once('exit', killOpen);
    open.add(this);
  }

  get moveAfterSeconds(): number {
    return Math.round(this.#limits.moveAfterMs / 1000);
  }

  get moved(): BackgroundCommand[] {
    return [...this.#jobs].filter(job => job.moved && !job.dropped).map(described);
  }

  running(command: string, cwd: string): BackgroundCommand | null {
    return [...this.#jobs].find(job => job.moved && !job.dropped && job.command === command && job.cwd === cwd) ?? null;
  }

  async run(shell: Shell, command: string, cwd: string, options: RunOptions): Promise<RunResult> {
    const seconds = timeoutSeconds(options.timeout);
    await access(cwd).catch(() => { throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`); });
    if (options.signal?.aborted) throw new Error('aborted');
    // Looked at with nothing awaited before it starts: two asked for at once are one.
    const already = options.background ? this.running(options.given ?? command, cwd) : null;
    if (already) return { exitCode: 0, already };
    // Before it starts: without a folder for its output there would be a process nothing here knows.
    const directory = this.#logDirectory();
    const fromStdin = shell.commandTransport === 'stdin';
    const child = spawn(shell.shell, fromStdin ? shell.args : [...shell.args, command], {
      cwd, detached: true, env: options.env ?? process.env, stdio: [fromStdin ? 'pipe' : 'ignore', 'pipe', 'pipe']
    });
    if (fromStdin) {
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(command);
    }
    // Without a PID the shell never started: a job for it would signal PID 0, this process's own group.
    if (child.pid === undefined) throw await new Promise<Error>(resolve => child.once('error', resolve));
    while (existsSync(join(directory, `bg-${this.#next}.log`))) this.#next += 1;
    const id = `bg-${this.#next++}`;
    const logPath = join(directory, `${id}.log`);
    const now = Date.now();
    const job: Job = {
      id, command: options.given ?? command, cwd, pid: child.pid, logPath, startedAt: now, child, log: createWriteStream(logPath), bytes: 0,
      lastOutputAt: now, checks: 0, moved: false, stopped: null, tail: '', limit: null, shellExit: null, toBackground: null, over: this.#track(child), dropped: false
    };
    // Output that cannot be kept, as on a full disk, does not hold the command up.
    const flow = () => { child.stdout?.resume(); child.stderr?.resume(); };
    job.log.on('error', flow);
    this.#jobs.add(job);
    return new Promise<RunResult>((resolve, reject) => {
      let timedOut = false;
      let interrupted = false;
      const abort = () => { if (!job.moved) killGroup(job); };
      options.signal?.addEventListener('abort', abort, { once: true });
      const leaveForeground = () => {
        clearTimeout(move);
        job.toBackground = null;
        options.signal?.removeEventListener('abort', abort);
      };
      const moveOut = (forMessage: boolean) => {
        if (job.dropped) return;
        if (!options.background && /^\s*sleep\b/.test(job.command)) {
          if (forMessage) interrupted = true;
          else timedOut = true;
          killGroup(job);
          return;
        }
        job.moved = true;
        if (options.background) job.asked = true;
        else if (forMessage) job.forMessage = true;
        leaveForeground();
        this.#changed();
        resolve({ exitCode: 0, moved: job });
      };
      const move = options.background ? undefined : setTimeout(() => moveOut(false), Math.min(options.waitMs ?? Infinity, this.#limits.moveAfterMs));
      job.toBackground = () => moveOut(true);
      job.limit = seconds === undefined ? null : setTimeout(() => {
        timedOut = true;
        job.stopped = `it reached its timeout of ${seconds} seconds`;
        killGroup(job);
      }, seconds * 1000);
      const written = (data: Buffer) => {
        job.bytes += data.length;
        job.lastOutputAt = Date.now();
        job.checks = 0;
        job.tail = `${job.tail}${data.toString('utf8')}`.slice(-TAIL_CHARACTERS);
        if (!job.log.write(data) && !job.log.errored) {
          child.stdout?.pause();
          child.stderr?.pause();
          job.log.once('drain', flow);
        }
        if (!job.moved) options.onData(data);
        if (job.bytes > this.#limits.maxOutputBytes && !job.stopped) {
          job.stopped = `its output passed ${Math.round(this.#limits.maxOutputBytes / 1024 ** 3)} GB`;
          killGroup(job);
        }
      };
      whenDone(child, written, (error, exitCode) => {
        leaveForeground();
        if (job.moved) return this.#shellEnded(job, exitCode);
        this.#forget(job);
        rmSync(logPath, { force: true });
        if (error) reject(error);
        else if (options.signal?.aborted) reject(new Error('aborted'));
        else if (interrupted) resolve({ exitCode: 0, cutShort: true });
        else if (timedOut) reject(new Error(`timeout:${seconds ?? this.moveAfterSeconds}`));
        else resolve({ exitCode });
      });
      if (options.background) moveOut(false);
    });
  }

  /// A message came for the agent while commands run in the foreground, which it would take only
  /// once they end: those that have run `minimumMs` go on in the background now, so it takes the
  /// message at once (2026-11-16 user's request); one that just started is left to end. Returns
  /// how many went.
  moveForMessage(minimumMs = MESSAGE_MOVE_AFTER_MS): number {
    const now = Date.now();
    const moving = [...this.#jobs].filter(job => job.toBackground && now - job.startedAt >= minimumMs);
    for (const job of moving) job.toBackground?.();
    return moving.length;
  }

  close(): void {
    this.#closing = true;
    this.kill();
    if (this.#poll) clearInterval(this.#poll);
    open.delete(this);
    if (!open.size) process.removeListener('exit', killOpen);
    if (this.#directory) rmSync(this.#directory, { recursive: true, force: true });
    this.#directory = null;
  }

  /// Ends all of them, or those begun at `since` or later, with nothing said of those in the
  /// background, and answers once they have ended; one that does not is kept, and this fails. Each is
  /// let go of as its shell ends: the group's number may be another's later.
  async drop(begun: (at: number) => boolean = () => true): Promise<void> {
    const dropped = [...this.#jobs].filter(job => begun(job.startedAt));
    for (const job of dropped) {
      job.dropped = true;
      killGroup(job);
      if (job.shellExit !== null) this.#forget(job);
    }
    this.#changed();
    const left = await groupsLeft(dropped.map(job => job.pid));
    if (!left.length) return;
    for (const job of dropped) if (left.includes(job.pid)) {
      job.dropped = false;
      this.#jobs.add(job);
    }
    this.#changed();
    throw new WorkLeft(`${left.length} commands still run`);
  }

  kill(): void {
    for (const job of this.#jobs) killGroup(job);
  }

  #logDirectory(): string {
    if (this.#kept) {
      mkdirSync(this.#kept, { recursive: true });
      return this.#kept;
    }
    return this.#directory ??= mkdtempSync(join(tmpdir(), 'orzen-bash-'));
  }

  #forget(job: Job): void {
    if (job.limit) clearTimeout(job.limit);
    this.#jobs.delete(job);
    // Not as its shell ends: what that started and left running writes on.
    job.child.stdout?.destroy();
    job.child.stderr?.destroy();
    job.over();
    job.log.end();
  }

  #shellEnded(job: Job, exitCode: number): void {
    if (job.dropped) return this.#forget(job);
    const left = groupMembers(job.pid);
    if (!left.length) return this.#ended(job, exitCode);
    job.shellExit = exitCode;
    if (this.#closing) return;
    this.#notify({
      content: [
        `The shell of background command ${job.id} \`${clip(job.command)}\` ended with exit code ${exitCode}, but processes it started are still running in its process group ${job.pid}:`,
        ...left.map(member => `- ${member}`),
        `${job.id} goes on in the background until they end, and you are told then. To stop them: kill -9 -- -${job.pid}`
      ].join('\n'),
      summary: `后台命令的 shell 已结束，留下 ${left.length} 个进程仍在运行：${clip(job.command, 80)}`,
      about: [job.id]
    });
  }

  #ended(job: Job, exitCode: number): void {
    this.#forget(job);
    if (this.#closing) return;
    const killed = !job.stopped && job.child.signalCode !== null && job.shellExit === null;
    const how = job.stopped ? `was stopped because ${job.stopped}`
      : job.child.signalCode && job.shellExit === null ? `was killed (${job.child.signalCode})` : `ended with exit code ${exitCode}`;
    const tail = job.tail.trim();
    this.#notify({
      content: [
        `Background command ${job.id} \`${clip(job.command)}\` ${how} after ${duration(Date.now() - job.startedAt)}.`,
        tail ? `Last output:\n${tail}` : 'It printed nothing.',
        job.log.errored ? `Its full output could not be kept (${job.log.errored.message}); what was: ${job.logPath}` : `Full output: ${job.logPath}`
      ].join('\n\n'),
      summary: `后台命令${job.stopped ? '已被结束' : '已结束'}：${clip(job.command, 80)}`,
      killed, ended: described(job)
    });
    // After its note, so whoever counts what is under way never sees neither.
    this.#changed();
  }

  #changed(): void {
    const { moved } = this;
    if (!this.#closing) this.#count(moved);
    if (moved.length && !this.#poll) {
      this.#poll = setInterval(() => this.#checkSilence(), this.#limits.pollMs);
      this.#poll.unref();
    } else if (!moved.length && this.#poll) {
      clearInterval(this.#poll);
      this.#poll = null;
    }
  }

  /// Stops what stayed silent too long. What is due a check asks the agent to look, in one message
  /// with whatever else is silent, so several quiet commands wake it once.
  #checkSilence(): void {
    for (const job of this.#jobs) {
      if (job.shellExit === null || job.ending || groupMembers(job.pid).length) continue;
      job.ending = true;
      // What they wrote last may still be on its way.
      setTimeout(() => { if (this.#jobs.has(job)) this.#ended(job, job.shellExit!); }, EXIT_STDIO_GRACE_MS);
    }
    const now = Date.now();
    const silent = [...this.#jobs].filter(job => job.moved && !job.stopped && !job.dropped);
    for (const job of silent) {
      if (now - job.lastOutputAt < this.#limits.stopSilentMs) continue;
      job.stopped = `it printed nothing for ${duration(this.#limits.stopSilentMs)}`;
      killGroup(job);
    }
    const left = silent.filter(job => !job.stopped);
    if (!left.some(job => now - job.lastOutputAt >= this.#checkAt(job.checks))) return;
    const note = this.checkIn(left.map(job => job.id));
    if (!note) return;
    for (const job of left.filter(entry => note.about!.includes(entry.id))) {
      job.checks = Math.max(job.checks, 1);
      while (now - job.lastOutputAt >= this.#checkAt(job.checks)) job.checks += 1;
    }
    this.#notify(note);
  }

  /// Asks to look at those of `ids` that still run in silence; null when none does.
  checkIn(ids: string[]): CommandNote | null {
    const now = Date.now();
    const quiet = [...this.#jobs].filter(job => ids.includes(job.id) && job.moved && !job.stopped && !job.dropped && now - job.lastOutputAt >= this.#limits.pollMs);
    if (!quiet.length) return null;
    return {
      check: true,
      content: [
        'This is a check-in, not a completion. These background commands are still running with no new output:',
        ...quiet.map(job => `- ${job.id} \`${clip(job.command)}\`: running for ${duration(now - job.startedAt)}, no new output for ${duration(now - job.lastOutputAt)}, process group ${job.pid}, output in ${job.logPath}`),
        `Each may be working quietly, or be stuck. Find out before waiting on: read its output, compare with what the command should be doing, and look at the process: \`ps -o stat,time,%cpu -g ${quiet[0]!.pid}\` shows whether its CPU time grows, ${INSPECT} shows what it is blocked on, and \`lsof -p PID\` shows its connections.`,
        `If one is stuck, stop it with \`kill -9 -- -GROUP\` and deal with the cause. If it is fine, leave it and end your turn: you are told when it ends. One silent for ${duration(this.#limits.stopSilentMs)} is stopped for you.`
      ].join('\n'),
      summary: `${quiet.length} 个后台命令没有新输出，已请 Agent 查看`,
      about: quiet.map(job => job.id)
    };
  }

  /// How long a command has been silent when its check number `checks` is due: the wait doubles.
  #checkAt(checks: number): number {
    return this.#limits.firstCheckMs * (2 ** (checks + 1) - 1);
  }
}

const open = new Set<BackgroundCommands>();
const killOpen = () => { for (const commands of open) commands.kill(); };

const INSPECT = process.platform === 'darwin' ? '`sample PID 1`' : '`ps -o wchan= -p PID`';

export function movedNote(job: MovedCommand, moveAfterSeconds: number, ignoredTimeout: number | null): string {
  return [
    job.asked ? `Runs in the background as ${job.id}; its full output goes to ${job.logPath}.` : job.forMessage
      ? `A message came for you while this command ran, so it was moved to the background as ${job.id}. It keeps running; its full output goes to ${job.logPath}. Read the message now.`
      : `Command did not complete within ${moveAfterSeconds} seconds and was moved to the background as ${job.id}. It keeps running; its full output goes to ${job.logPath}.`,
    'You are told when it ends, so do not poll or sleep waiting for it: go on with other work or end your turn.',
    `To stop it: kill -9 -- -${job.pid}`,
    ...(ignoredTimeout === null ? [] : [`The timeout of ${ignoredTimeout} was ignored: timeout is in seconds, and a value this large is taken for milliseconds.`])
  ].join('\n');
}

export const CUT_SHORT = 'A message came for you, so this command, a wait that begins with sleep, was ended before it was over: what comes after the sleep did not run, or not to its end. Read the message now, then see what is still to be done.';

export function alreadyRunningNote(job: BackgroundCommand): string {
  return `Not started: this same command, in this folder, is already running in the background as ${job.id} (for ${duration(Date.now() - job.startedAt)}), with its output in ${job.logPath}. Let it finish: you are told when it ends. To run it again now, stop it first: kill -9 -- -${job.pid}`;
}

function timeoutSeconds(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('Invalid timeout: must be a finite number of seconds');
  return timeout >= MISTAKEN_TIMEOUT ? undefined : timeout;
}

function described({ id, command, cwd, pid, logPath, startedAt }: Job): BackgroundCommand {
  return { id, command, cwd, pid, logPath, startedAt };
}

export function groupMembers(group: number): string[] {
  if (group <= 0) return [];
  try {
    process.kill(-group, 0);
  } catch {
    return [];
  }
  let listing: string;
  try {
    listing = execFileSync('ps', ['-A', '-o', 'pid=,pgid=,command='], { encoding: 'utf8' });
  } catch {
    return [`${group}`];
  }
  return listing.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return match && Number(match[2]) === group ? [`${match[1]} ${clip(match[3]!, 120)}`] : [];
  });
}

async function groupsLeft(groups: number[]): Promise<number[]> {
  const deadline = Date.now() + GROUP_END_MS;
  for (;;) {
    const left = groups.filter(runs);
    if (!left.length || Date.now() > deadline) return left;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function runs(group: number): boolean {
  if (group <= 0) return false;
  try {
    return process.kill(-group, 0);
  } catch {
    return false;
  }
}

function killGroup(job: Job): void {
  try {
    if (job.pid <= 0) throw new Error('no process group');
    process.kill(-job.pid, 'SIGKILL');
  } catch {
    job.child.kill('SIGKILL');
  }
}

function whenDone(child: ChildProcess, onData: (data: Buffer) => void, done: (error: Error | null, exitCode: number) => void): void {
  let finished = false;
  let exited = false;
  let grace: NodeJS.Timeout | undefined;
  const finish = (error: Error | null) => {
    if (finished) return;
    finished = true;
    clearTimeout(grace);
    const signal = child.signalCode;
    done(error, child.exitCode ?? (signal ? 128 + (osConstants.signals[signal] ?? 0) : 1));
  };
  const armGrace = () => {
    clearTimeout(grace);
    grace = setTimeout(() => finish(null), EXIT_STDIO_GRACE_MS);
  };
  const data = (chunk: Buffer) => {
    onData(chunk);
    if (exited) armGrace();
  };
  child.stdout?.on('data', data);
  child.stderr?.on('data', data);
  child.once('error', error => finish(error));
  child.once('exit', () => {
    exited = true;
    armGrace();
  });
  child.once('close', () => finish(null));
}

function clip(text: string, limit = 200): string {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

function duration(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
