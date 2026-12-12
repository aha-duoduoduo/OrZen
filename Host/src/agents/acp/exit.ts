import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { homedir } from 'node:os';
import type { Log } from '../../contracts/extensions.ts';
import { packageVersion } from '../program.ts';
import type { AcpAgentConfig } from './session.ts';

/// The apps show 160 characters of a failure, its first line.
const SAID_LIMIT = 120;
const KEPT_LINES = 60;
/// After it is gone, how long what it still had to say may take: a process it started may hold
/// its stderr open.
const DRAIN_MS = 500;
/// How long a process that closed its output has to end.
const EXIT_MS = 3_000;

/// Why an agent's process ended by itself: what it wrote to stderr, which the connection's own
/// error ("ACP connection closed") says nothing of.
export class AcpExit {
  #child: ChildProcessWithoutNullStreams;
  #config: AcpAgentConfig;
  #lines: string[] = [];
  #drained: Promise<unknown>;
  #version: string | null = null;
  #closed: () => boolean = () => false;

  constructor(child: ChildProcessWithoutNullStreams, config: AcpAgentConfig, log: Log) {
    this.#child = child;
    this.#config = config;
    const clean = cleaner();
    let rest = '';
    const take = (text: string) => {
      const lines = (rest + text).split('\n');
      rest = lines.pop()!;
      for (const line of lines) {
        const said = clean(line);
        if (!said) continue;
        this.#lines = [...this.#lines, said].slice(-KEPT_LINES);
        log('acp.stderr', { agent: config.id, line: said.slice(0, 2000) });
      }
    };
    child.stderr.setEncoding('utf8').on('data', take);
    this.#drained = new Promise<void>(resolve => child.stderr.once('close', () => { take('\n'); resolve(); }));
  }

  /// `closed` says whether the connection is gone.
  connected(closed: () => boolean): void {
    this.#closed = closed;
  }

  /// The version it said as it connected.
  set version(version: string | null | undefined) {
    this.#version = version ?? null;
  }

  get gone(): boolean {
    // Its stdin closes first when a message is what finds it gone.
    return this.#closed() || this.#child.stdin.destroyed || this.#child.exitCode !== null || this.#child.signalCode !== null;
  }

  /// `error`, or why the process ended when that is what it comes from.
  async failure(error: unknown): Promise<unknown> {
    if (!this.gone) return error;
    const reason = await this.reason();
    return reason ? new Error(reason) : error;
  }

  /// In a line for the user, why the process ended; null for one that did not.
  async reason(): Promise<string | null> {
    const ended = () => this.#child.exitCode !== null || this.#child.signalCode !== null;
    if (!ended()) await before(new Promise(resolve => this.#child.once('exit', resolve)), EXIT_MS);
    if (!ended()) return null;
    await before(this.#drained, DRAIN_MS);
    const said = this.#config.flavor?.exited?.(this.#lines) ?? essence(this.#lines);
    if (said) return `${this.#config.name} 已退出：${said.length > SAID_LIMIT ? `${said.slice(0, SAID_LIMIT)}…` : said}`;
    const version = this.#version ?? await this.#config.program?.version().catch(() => null) ?? await packageVersion(this.#config.command);
    const code = this.#child.exitCode === null ? `信号 ${this.#child.signalCode}` : `退出码 ${this.#child.exitCode}`;
    return `${[this.#config.name, version].filter(Boolean).join(' ')} 没有说明原因就退出了（${code}）`;
  }
}

async function before(what: Promise<unknown>, milliseconds: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([what, new Promise(resolve => { timer = setTimeout(resolve, milliseconds); })]);
  clearTimeout(timer);
}

/// Its error, or else the last thing it said; never the stack under it, nor what OpenCode 1.3 says
/// each time it makes its database.
function essence(lines: string[]): string | null {
  const said = lines.filter(line => !/^(at |Node\.js v|goroutine |\^+$|Performing one time database migration|sqlite-migration:|Database migration complete)/.test(line));
  const error = said.findLast(line => /^(\w*Error|error|fatal|fatal error|panic)\b[^:]{0,40}: /i.test(line));
  return (error ?? said.at(-1) ?? null)?.replace(/^error: /i, '') ?? null;
}

/// Each line as it may be logged and shown: without colours, keys, or what it quotes of the user's
/// configuration. OpenCode 1 prints a configuration it cannot read whole, between `--- JSONC Input
/// ---` and `--- Errors ---`, the faulty line again under its error, and the value of a wrong field
/// after `got` (1.19.6, 2026-12-13).
export function cleaner(): (line: string) => string | null {
  let part: 'input' | 'errors' | null = null;
  return raw => {
    const line = raw.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').trim();
    const mark = /^--- (JSONC Input|Errors|End) ---$/.exec(line)?.[1];
    if (mark) {
      part = mark === 'JSONC Input' ? 'input' : mark === 'Errors' ? 'errors' : null;
      return null;
    }
    if (part === 'input' || (part === 'errors' && !/^\w+ at line \d+, column \d+$/.test(line))) return null;
    return line
      .replace(/^(↳ Expected .*?), got .* (\S+)$/, '$1 $2')
      .replaceAll(homedir(), '~')
      .replace(/\b(Bearer|Basic) \S+/gi, '$1 …')
      .replace(/(\/\/)[^/\s@]+@/g, '$1…@')
      .replace(/((?:key|token|secret|password)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi, '$1…')
      .replace(/\b(sk|pk|ghp|xox[a-z])[-_][\w-]{8,}/g, '…')
      .replace(/(?<![\w/.-])(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{32,}(?![\w/.-])/gi, '…') || null;
  };
}
