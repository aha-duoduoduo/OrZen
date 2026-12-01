import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

/// Terminals the Host keeps open for agents' own command-line interfaces, in a tmux server of its
/// own (never the user's): a session outlives the Host, so an agent goes on working while the
/// Host restarts, and can be looked at in a real terminal (`tmux -L <socket> attach -t <name>`).
export class Tmux {
  readonly path: string;
  readonly socket: string;

  constructor(path: string, socket: string) {
    this.path = path;
    this.socket = socket;
  }

  /// Whether the session is running.
  async has(name: string): Promise<boolean> {
    return this.#run(['has-session', '-t', `=${name}`]).then(() => true, () => false);
  }

  /// Starts `command` in a new detached session of `cols` by `rows`, in `cwd`, with `env` its whole
  /// environment. The server takes the environment of the command that starts it and hands it to
  /// every session, so that command runs with `env` too: a variable left out of `env`, such as one
  /// that marks a process started inside Claude Code, stays out of the session.
  async start(name: string, options: { cwd: string; cols: number; rows: number; env: Record<string, string>; command: string[] }): Promise<void> {
    const environment = Object.entries(options.env).flatMap(([key, value]) => ['-e', `${key}=${value}`]);
    await this.#run(['new-session', '-d', '-s', name, '-x', String(options.cols), '-y', String(options.rows), '-c', options.cwd,
      ...environment, '--', ...options.command], undefined, options.env);
    // The session stays as the program left it when it exits, so its last words can be read.
    await this.#run(['set-option', '-t', `=${name}`, 'remain-on-exit', 'on']).catch(() => undefined);
  }

  /// The sessions of this server.
  async sessions(): Promise<string[]> {
    const listed = await this.#run(['list-sessions', '-F', '#{session_name}']).catch(() => '');
    return listed.split('\n').map(name => name.trim()).filter(Boolean);
  }

  /// Whether the session is there and its program still running.
  async alive(name: string): Promise<boolean> {
    return (await this.has(name)) && !(await this.exited(name));
  }

  /// The visible screen as plain text, a line for each row.
  async capture(name: string): Promise<string> {
    return this.#run(['capture-pane', '-p', '-t', `=${name}:`]);
  }

  /// The process ID of the program in the session.
  async pid(name: string): Promise<number | null> {
    const pid = Number.parseInt(await this.#run(['display-message', '-p', '-t', `=${name}:`, '#{pane_pid}']).catch(() => ''), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }

  /// Whether the program in the session has exited.
  async exited(name: string): Promise<boolean> {
    const dead = await this.#run(['display-message', '-p', '-t', `=${name}:`, '#{pane_dead}']).catch(() => '1');
    return dead.trim() === '1';
  }

  /// Presses keys, in tmux's names: `Enter`, `Escape`, `Down`, `BTab`, `C-u`.
  async keys(name: string, ...keys: string[]): Promise<void> {
    await this.#run(['send-keys', '-t', `=${name}:`, ...keys]);
  }

  /// Pastes text as a terminal does, inside bracketed-paste marks when the program asked for them,
  /// so newlines stay in the text instead of submitting it.
  async paste(name: string, text: string): Promise<void> {
    const buffer = `orzen-${randomUUID()}`;
    await this.#run(['load-buffer', '-b', buffer, '-'], text);
    // Pasted, tmux deletes it (-d); not pasted, it is deleted here.
    await this.#run(['paste-buffer', '-p', '-d', '-b', buffer, '-t', `=${name}:`]).catch(async error => {
      await this.#run(['delete-buffer', '-b', buffer]).catch(() => undefined);
      throw error;
    });
  }

  async kill(name: string): Promise<void> {
    await this.#run(['kill-session', '-t', `=${name}`]).catch(() => undefined);
  }

  #run(args: string[], input?: string, env?: Record<string, string>): Promise<string> {
    const full = ['-L', this.socket, ...args];
    if (input === undefined) {
      return new Promise((resolve, reject) => {
        execFile(this.path, full, { maxBuffer: 4 * 1024 * 1024, ...(env ? { env } : {}) }, (error, stdout, stderr) => {
          if (error) reject(new Error(stderr.trim() || error.message));
          else resolve(stdout);
        });
      });
    }
    return new Promise((resolve, reject) => {
      const child = spawn(this.path, full, { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      // tmux that ended before taking its input says why on close.
      child.stdin.on('error', () => undefined);
      child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(stderr.trim() || `tmux 退出码 ${code}`)));
      child.stdin.end(input);
    });
  }
}
