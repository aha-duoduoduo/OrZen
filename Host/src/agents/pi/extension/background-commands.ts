import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { access } from 'node:fs/promises';
import { createWriteStream, mkdtempSync, rmSync, type WriteStream } from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { join } from 'node:path';

export interface BackgroundLimits {
  /// How long a command may hold up the agent before it goes on in the background.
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

/// `timeout` is in seconds, but models write milliseconds out of habit. A value this large is
/// nearly always that mistake, and read as seconds it would mean hours; it is ignored.
export const MISTAKEN_TIMEOUT = 10_000;
const EXIT_STDIO_GRACE_MS = 100;
/// A command that has run this long when a message comes goes to the background for it; a shorter
/// one is about to end, and the message waits for it.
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
  /// Seconds, as the agent asked.
  timeout?: number;
  env?: NodeJS.ProcessEnv;
}

export interface Note {
  /// What the agent is told.
  content: string;
  /// A line for the conversation.
  summary: string;
  /// It ended by a signal nobody here sent, as when the agent killed it.
  killed?: boolean;
}

interface RunResult {
  exitCode: number;
  /// The command goes on in the background; the agent is told when it ends.
  moved?: BackgroundCommand;
}

export interface BackgroundCommand {
  id: string;
  command: string;
  cwd: string;
  pid: number;
  logPath: string;
  startedAt: number;
  /// It went to the background early, for a message that came while it ran.
  forMessage?: boolean;
}

interface Job extends BackgroundCommand {
  child: ChildProcess;
  log: WriteStream;
  bytes: number;
  lastOutputAt: number;
  /// How many checks on its silence have gone by since its last output.
  checks: number;
  moved: boolean;
  /// Why the Host side stopped it; null when it ended by itself.
  stopped: string | null;
  tail: string;
  /// The timeout the agent asked for, which stays on processes left behind by its shell.
  limit: NodeJS.Timeout | null;
  /// The shell's exit code, once it ended while processes it started were still running.
  shellExit: number | null;
  /// Moves it to the background now, while it runs in the foreground.
  toBackground: (() => void) | null;
}

/// Runs an agent's commands so that none holds it up for long: one still running after
/// `moveAfterMs` goes on in the background and the tool call returns. The agent is told when it
/// ends, and asked to look if it stays silent; nothing here decides that it is stuck, except that
/// a command silent for `stopSilentMs` is stopped. A command in the background ends when its whole
/// process group has: a shell killed on its own leaves what it started running, as a `pkill -f`
/// on the command's words does. It runs inside Pi, and knows nothing of Pi.
export class BackgroundCommands {
  #limits: BackgroundLimits;
  #notify: (note: Note) => void;
  #count: (running: number) => void;
  #jobs = new Set<Job>();
  #next = 1;
  #directory: string | null = null;
  #poll: NodeJS.Timeout | null = null;
  #closing = false;

  constructor(options: { limits?: Partial<BackgroundLimits>; notify(note: Note): void; count(running: number): void }) {
    this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.#notify = options.notify;
    this.#count = options.count;
    // Pi's own shutdown normally comes first; this covers a signal that ends it.
    process.once('exit', this.#killAll);
  }

  get moveAfterSeconds(): number {
    return Math.round(this.#limits.moveAfterMs / 1000);
  }

  /// The same command in the same folder, already going on in the background.
  running(command: string, cwd: string): BackgroundCommand | null {
    return [...this.#jobs].find(job => job.moved && job.command === command && job.cwd === cwd) ?? null;
  }

  async run(shell: Shell, command: string, cwd: string, options: RunOptions): Promise<RunResult> {
    const seconds = timeoutSeconds(options.timeout);
    await access(cwd).catch(() => { throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`); });
    if (options.signal?.aborted) throw new Error('aborted');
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
    const id = `bg-${this.#next++}`;
    const logPath = join(this.#logDirectory(), `${id}.log`);
    const now = Date.now();
    const job: Job = {
      id, command, cwd, pid: child.pid, logPath, startedAt: now, child, log: createWriteStream(logPath), bytes: 0,
      lastOutputAt: now, checks: 0, moved: false, stopped: null, tail: '', limit: null, shellExit: null, toBackground: null
    };
    job.log.on('error', () => undefined);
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
        // A sleep has nothing to go on with: it is how an agent waits, and it is told not to.
        if (/^\s*sleep\b/.test(command)) {
          if (forMessage) interrupted = true;
          else timedOut = true;
          killGroup(job);
          return;
        }
        job.moved = true;
        if (forMessage) job.forMessage = true;
        leaveForeground();
        this.#changed();
        resolve({ exitCode: 0, moved: job });
      };
      const move = setTimeout(() => moveOut(false), this.#limits.moveAfterMs);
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
        if (!job.log.write(data)) {
          child.stdout?.pause();
          child.stderr?.pause();
          job.log.once('drain', () => { child.stdout?.resume(); child.stderr?.resume(); });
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
        else if (interrupted) resolve({ exitCode: 0 });
        else if (timedOut) reject(new Error(`timeout:${seconds ?? this.moveAfterSeconds}`));
        else resolve({ exitCode });
      });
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

  /// Ends everything without telling the agent: its session is going away.
  close(): void {
    this.#closing = true;
    this.#killAll();
    if (this.#poll) clearInterval(this.#poll);
    process.removeListener('exit', this.#killAll);
    if (this.#directory) rmSync(this.#directory, { recursive: true, force: true });
    this.#directory = null;
  }

  #killAll = (): void => {
    for (const job of this.#jobs) killGroup(job);
  };

  #logDirectory(): string {
    return this.#directory ??= mkdtempSync(join(tmpdir(), 'orzen-bash-'));
  }

  #forget(job: Job): void {
    if (job.limit) clearTimeout(job.limit);
    this.#jobs.delete(job);
    job.log.end();
  }

  /// The shell of a command in the background ended; what it started may not have.
  #shellEnded(job: Job, exitCode: number): void {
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
      summary: `后台命令的 shell 已结束，留下 ${left.length} 个进程仍在运行：${clip(job.command, 80)}`
    });
  }

  #ended(job: Job, exitCode: number): void {
    this.#forget(job);
    this.#changed();
    if (this.#closing) return;
    const killed = !job.stopped && (job.child.signalCode !== null || job.shellExit !== null);
    const how = job.stopped ? `was stopped because ${job.stopped}`
      : job.child.signalCode && job.shellExit === null ? `was killed (${job.child.signalCode})` : `ended with exit code ${exitCode}`;
    const tail = job.tail.trim();
    this.#notify({
      content: [
        `Background command ${job.id} \`${clip(job.command)}\` ${how} after ${duration(Date.now() - job.startedAt)}.`,
        tail ? `Last output:\n${tail}` : 'It printed nothing.',
        `Full output: ${job.logPath}`
      ].join('\n\n'),
      summary: `后台命令${job.stopped ? '已被结束' : '已结束'}：${clip(job.command, 80)}`,
      killed
    });
  }

  /// The count for the Host, and the check on silence, which runs while anything is in the background.
  #changed(): void {
    const moved = [...this.#jobs].filter(job => job.moved);
    if (!this.#closing) this.#count(moved.length);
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
      if (job.shellExit !== null && !groupMembers(job.pid).length) this.#ended(job, job.shellExit);
    }
    const now = Date.now();
    const silent = [...this.#jobs].filter(job => job.moved && !job.stopped);
    for (const job of silent) {
      if (now - job.lastOutputAt < this.#limits.stopSilentMs) continue;
      job.stopped = `it printed nothing for ${duration(this.#limits.stopSilentMs)}`;
      killGroup(job);
    }
    const left = silent.filter(job => !job.stopped);
    if (!left.some(job => now - job.lastOutputAt >= this.#checkAt(job.checks))) return;
    const quiet = left.filter(job => now - job.lastOutputAt >= this.#limits.pollMs);
    for (const job of quiet) {
      job.checks = Math.max(job.checks, 1);
      while (now - job.lastOutputAt >= this.#checkAt(job.checks)) job.checks += 1;
    }
    this.#notify({
      content: [
        'This is a check-in, not a completion. These background commands are still running with no new output:',
        ...quiet.map(job => `- ${job.id} \`${clip(job.command)}\`: running for ${duration(now - job.startedAt)}, no new output for ${duration(now - job.lastOutputAt)}, process group ${job.pid}, output in ${job.logPath}`),
        `Each may be working quietly, or be stuck. Find out before waiting on: read its output, compare with what the command should be doing, and look at the process: \`ps -o stat,time,%cpu -g ${quiet[0]!.pid}\` shows whether its CPU time grows, ${INSPECT} shows what it is blocked on, and \`lsof -p PID\` shows its connections.`,
        `If one is stuck, stop it with \`kill -9 -- -GROUP\` and deal with the cause. If it is fine, leave it and end your turn: you are told when it ends. One silent for ${duration(this.#limits.stopSilentMs)} is stopped for you.`
      ].join('\n'),
      summary: `${quiet.length} 个后台命令没有新输出，已请 Agent 查看`
    });
  }

  /// How long a command has been silent when its check number `checks` is due: the wait doubles.
  #checkAt(checks: number): number {
    return this.#limits.firstCheckMs * (2 ** (checks + 1) - 1);
  }
}

const INSPECT = process.platform === 'darwin' ? '`sample PID 1`' : '`ps -o wchan= -p PID`';

/// What the tool result says of a command that went on in the background.
export function movedNote(job: BackgroundCommand, moveAfterSeconds: number, ignoredTimeout: number | null): string {
  return [
    job.forMessage
      ? `A message came for you while this command ran, so it was moved to the background as ${job.id}. It keeps running; its full output goes to ${job.logPath}. Read the message now.`
      : `Command did not complete within ${moveAfterSeconds} seconds and was moved to the background as ${job.id}. It keeps running; its full output goes to ${job.logPath}.`,
    'You are told when it ends, so do not poll or sleep waiting for it: go on with other work or end your turn.',
    `To stop it: kill -9 -- -${job.pid}`,
    ...(ignoredTimeout === null ? [] : [`The timeout of ${ignoredTimeout} was ignored: timeout is in seconds, and a value this large is taken for milliseconds.`])
  ].join('\n');
}

export function alreadyRunningNote(job: BackgroundCommand): string {
  return `Not started: this same command, in this folder, is already running in the background as ${job.id} (for ${duration(Date.now() - job.startedAt)}), with its output in ${job.logPath}. Let it finish: you are told when it ends. To run it again now, stop it first: kill -9 -- -${job.pid}`;
}

/// The seconds a timeout means, or undefined when there is none or it is taken for a mistake.
function timeoutSeconds(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('Invalid timeout: must be a finite number of seconds');
  return timeout >= MISTAKEN_TIMEOUT ? undefined : timeout;
}

/// The processes still in a process group, as `PID command`.
function groupMembers(group: number): string[] {
  if (group <= 0) return [];
  try {
    process.kill(-group, 0);
  } catch {
    return [];
  }
  const listing = execFileSync('ps', ['-A', '-o', 'pid=,pgid=,command='], { encoding: 'utf8' });
  return listing.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return match && Number(match[2]) === group ? [`${match[1]} ${clip(match[3]!, 120)}`] : [];
  });
}

function killGroup(job: Job): void {
  try {
    if (job.pid <= 0) throw new Error('no process group');
    process.kill(-job.pid, 'SIGKILL');
  } catch {
    job.child.kill('SIGKILL');
  }
}

/// Hands on a child's output and calls back when it ended. A descendant may keep its pipes open
/// after it exits: then it is done once they fall quiet, without waiting for them to close.
function whenDone(child: ChildProcess, onData: (data: Buffer) => void, done: (error: Error | null, exitCode: number) => void): void {
  let finished = false;
  let exited = false;
  let grace: NodeJS.Timeout | undefined;
  const finish = (error: Error | null) => {
    if (finished) return;
    finished = true;
    clearTimeout(grace);
    child.stdout?.destroy();
    child.stderr?.destroy();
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
