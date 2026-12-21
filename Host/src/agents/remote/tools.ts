import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rm, stat, writeFile, glob } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { REMOTE_TOOLS_SERVER } from '../../contracts/agents.ts';
import { errorText } from '../../contracts/errors.ts';
import { shellQuote } from '../process.ts';

const OUTPUT_LIMIT = 30_000;
const READ_LINES = 2_000;
const LINE_LIMIT = 2_000;
const FOUND_LIMIT = 200;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

interface Result {
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[];
  isError?: boolean;
}

const fail = (text: string): Result => ({ content: [{ type: 'text', text }], isError: true });
const done = (text: string): Result => ({ content: [{ type: 'text', text }] });

const TOOLS = [
  {
    name: 'Bash',
    description: 'Runs a shell command on the machine you work on. The working directory carries over between calls; other shell state does not. Output past 30000 characters is cut in the middle.',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object', required: ['command'],
      properties: { command: { type: 'string' }, description: { type: 'string' }, timeout: { type: 'number', description: 'Milliseconds, at most 600000. By default 120000.' } }
    }
  },
  {
    name: 'Read',
    description: 'Reads a file on the machine you work on, with line numbers, or shows a picture. Reads 2000 lines from the start unless told otherwise.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object', required: ['file_path'],
      properties: { file_path: { type: 'string' }, offset: { type: 'number', description: 'Line to start at, from 1.' }, limit: { type: 'number' } }
    }
  },
  {
    name: 'Write',
    description: 'Writes a file on the machine you work on, replacing what is there. Prefer Edit for changing an existing file.',
    annotations: { readOnlyHint: false },
    inputSchema: { type: 'object', required: ['file_path', 'content'], properties: { file_path: { type: 'string' }, content: { type: 'string' } } }
  },
  {
    name: 'Edit',
    description: 'Replaces exact text in a file on the machine you work on. old_string must occur exactly once unless replace_all is set. Read the file first.',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object', required: ['file_path', 'old_string', 'new_string'],
      properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }
    }
  },
  {
    name: 'Glob',
    description: 'Finds files by pattern, such as **/*.ts, on the machine you work on, newest first. Skips .git and node_modules.',
    annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', required: ['pattern'], properties: { pattern: { type: 'string' }, path: { type: 'string' } } }
  },
  {
    name: 'Grep',
    description: 'Searches file contents by regular expression on the machine you work on, with ripgrep where it is there.',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object', required: ['pattern'],
      properties: {
        pattern: { type: 'string' }, path: { type: 'string' }, glob: { type: 'string' }, case_insensitive: { type: 'boolean' },
        files_only: { type: 'boolean', description: 'List the files that match, not the lines.' }
      }
    }
  }
];

export class MachineTools {
  #cwd: string;
  #root: string;
  #environment: () => Promise<NodeJS.ProcessEnv>;

  constructor(cwd: string, environment: () => Promise<NodeJS.ProcessEnv>) {
    this.#cwd = cwd;
    this.#root = cwd;
    this.#environment = environment;
  }

  async handle(message: { id?: unknown; method?: string; params?: Record<string, any> }, signal: AbortSignal): Promise<unknown> {
    const respond = (result: unknown) => ({ jsonrpc: '2.0', id: message.id, result });
    switch (message.method) {
      case 'initialize':
        return respond({
          protocolVersion: String(message.params?.protocolVersion ?? '2025-06-18'),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: REMOTE_TOOLS_SERVER, title: 'The machine you work on', version: '1' }
        });
      case 'ping': return respond({});
      case 'tools/list': return respond({ tools: TOOLS });
      case 'tools/call': {
        const result = await this.#call(String(message.params?.name), (message.params?.arguments ?? {}) as Record<string, any>, signal)
          .catch(error => fail(errorText(error)));
        return respond(result);
      }
      default:
        return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `不支持 ${message.method}` } };
    }
  }

  #call(name: string, args: Record<string, any>, signal: AbortSignal): Promise<Result> {
    switch (name) {
      case 'Bash': return this.#bash(args, signal);
      case 'Read': return this.#read(args);
      case 'Write': return this.#write(args);
      case 'Edit': return this.#edit(args);
      case 'Glob': return this.#glob(args);
      case 'Grep': return this.#grep(args, signal);
      default: return Promise.resolve(fail(`没有 ${name} 这个工具`));
    }
  }

  #path(value: unknown): string {
    if (typeof value !== 'string' || !value) throw new Error('缺少路径');
    return isAbsolute(value) ? value : resolve(this.#cwd, value);
  }

  async #bash(args: Record<string, any>, signal: AbortSignal): Promise<Result> {
    const place = join(tmpdir(), `orzen-cwd-${randomUUID()}`);
    const timeout = Math.min(Number(args.timeout) > 0 ? Number(args.timeout) : DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
    const script = `cd ${shellQuote(this.#cwd)} 2>/dev/null || cd ${shellQuote(this.#root)}\n${String(args.command ?? '')}\n__orzen_status=$?\npwd > ${shellQuote(place)} 2>/dev/null\nexit $__orzen_status`;
    const environment = await this.#environment();
    const ran = await run(environment.SHELL || process.env.SHELL || '/bin/sh', ['-c', script], { cwd: this.#root, env: environment, timeout, signal });
    const moved = await readFile(place, 'utf8').then(text => text.trim(), () => '');
    await rm(place, { force: true });
    if (moved) this.#cwd = moved;
    const tail = ran.timedOut ? `\n[stopped after ${timeout} ms]` : ran.stopped ? '\n[stopped]' : ran.code ? `\n[exit code ${ran.code}]` : '';
    return { content: [{ type: 'text', text: (clip(ran.output.trimEnd()) + tail).trim() || '(no output)' }], ...(ran.code || ran.timedOut || ran.stopped ? { isError: true } : {}) };
  }

  async #read(args: Record<string, any>): Promise<Result> {
    const path = this.#path(args.file_path);
    const image = IMAGE_TYPES[extname(path).toLowerCase()];
    if (image) return { content: [{ type: 'image', data: await readFile(path, 'base64'), mimeType: image }] };
    const lines = (await readFile(path, 'utf8')).split('\n');
    if (lines.at(-1) === '') lines.pop();
    const start = Math.max(1, Math.floor(Number(args.offset) || 1));
    const count = Math.floor(Number(args.limit) || READ_LINES);
    const shown = lines.slice(start - 1, start - 1 + count).map((line, index) => `${String(start + index).padStart(6)}\t${line.length > LINE_LIMIT ? `${line.slice(0, LINE_LIMIT)}…` : line}`);
    const rest = lines.length - (start - 1 + shown.length);
    return done(`${shown.join('\n') || '(empty)'}${rest > 0 ? `\n[${rest} more lines]` : ''}`);
  }

  /// A file to change, where the path given leads. Whether a change goes ahead without asking is
  /// decided on the lending machine from the path as given, against the first working directory
  /// (`machineToolAllowed`): a relative one after the shell moved, or one that leaves it through a
  /// link, would lead elsewhere, so the agent is told to give the path itself.
  async #target(value: unknown): Promise<string> {
    if (typeof value === 'string' && value && !isAbsolute(value) && this.#cwd !== this.#root) {
      throw new Error(`The shell is in ${this.#cwd}, not the working directory ${this.#root}: give file_path as an absolute path.`);
    }
    const path = this.#path(value);
    const root = await realpath(this.#root).catch(() => this.#root);
    if (!within(this.#root, path)) return path;
    const real = await realPath(path);
    if (!within(root, real)) throw new Error(`${String(value)} leads through a link to ${real}, outside the working directory: give that path.`);
    return path;
  }

  async #write(args: Record<string, any>): Promise<Result> {
    const path = await this.#target(args.file_path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, String(args.content ?? ''));
    return done(`Wrote ${path}`);
  }

  async #edit(args: Record<string, any>): Promise<Result> {
    const path = await this.#target(args.file_path);
    const text = await readFile(path, 'utf8');
    const old = String(args.old_string ?? '');
    if (!old) return fail('old_string 是空的');
    const count = text.split(old).length - 1;
    if (!count) return fail(`在 ${path} 里没有找到 old_string`);
    if (count > 1 && !args.replace_all) return fail(`old_string 在 ${path} 里出现了 ${count} 次：多带一些上下文，或设 replace_all`);
    await writeFile(path, text.replaceAll(old, () => String(args.new_string ?? '')));
    return done(`Edited ${path}: ${count} replacement${count > 1 ? 's' : ''}`);
  }

  async #glob(args: Record<string, any>): Promise<Result> {
    const base = args.path ? this.#path(args.path) : this.#cwd;
    const found: { path: string; at: number }[] = [];
    for await (const entry of glob(String(args.pattern), { cwd: base, exclude: name => name === '.git' || name === 'node_modules' })) {
      const path = resolve(base, String(entry));
      const info = await stat(path).catch(() => null);
      if (info?.isFile()) found.push({ path, at: info.mtimeMs });
    }
    found.sort((a, b) => b.at - a.at);
    const extra = found.length - FOUND_LIMIT;
    return done(`${found.slice(0, FOUND_LIMIT).map(entry => relative(this.#cwd, entry.path) || entry.path).join('\n') || 'No files found'}${extra > 0 ? `\n[${extra} more]` : ''}`);
  }

  async #grep(args: Record<string, any>, signal: AbortSignal): Promise<Result> {
    const environment = await this.#environment();
    const target = args.path ? this.#path(args.path) : '.';
    const common = [...(args.case_insensitive ? ['-i'] : []), ...(args.files_only ? ['-l'] : ['-n'])];
    const ripgrep = ['--no-heading', '--color=never', ...common, ...(args.glob ? ['--glob', String(args.glob)] : []), '-e', String(args.pattern), target];
    const plain = ['-rE', '--exclude-dir=.git', '--exclude-dir=node_modules', ...common, ...(args.glob ? [`--include=${args.glob}`] : []), '-e', String(args.pattern), target];
    const options = { cwd: this.#cwd, env: environment, timeout: MAX_TIMEOUT_MS, signal };
    let ran = await run('rg', ripgrep, options);
    if (ran.missing) ran = await run('grep', plain, options);
    if (ran.missing) return fail('这台主机没有 rg 和 grep');
    if (ran.code === 1 && !ran.output.trim()) return done('No matches found');
    return ran.code && ran.code !== 1 ? fail(clip(ran.output)) : done(clip(ran.output.trimEnd()));
  }
}

interface Ran {
  output: string;
  code: number | null;
  timedOut: boolean;
  stopped: boolean;
  missing: boolean;
}

function run(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; signal: AbortSignal }): Promise<Ran> {
  return new Promise(done => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let timedOut = false;
    let stopped = false;
    const take = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.length > OUTPUT_LIMIT * 4) output = `${output.slice(0, OUTPUT_LIMIT)}${output.slice(-OUTPUT_LIMIT)}`;
    };
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch { /* already gone */ }
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, options.timeout);
    const abort = () => { stopped = true; kill(); };
    options.signal.addEventListener('abort', abort, { once: true });
    if (options.signal.aborted) abort();
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const finish = (code: number | null, missing: boolean) => {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', abort);
      done({ output, code, timedOut, stopped, missing });
    };
    child.on('error', error => finish(null, (error as NodeJS.ErrnoException).code === 'ENOENT'));
    child.on('close', code => finish(code, false));
  });
}

function clip(text: string): string {
  if (text.length <= OUTPUT_LIMIT) return text;
  const part = OUTPUT_LIMIT / 2;
  return `${text.slice(0, part)}\n…[${text.length - OUTPUT_LIMIT} characters left out]…\n${text.slice(-part)}`;
}

function within(folder: string, path: string): boolean {
  const inside = relative(folder, path);
  return !inside.startsWith('..') && !isAbsolute(inside);
}

/// Where a path leads, links followed, for one that may not be there yet: its nearest folder that is.
async function realPath(path: string): Promise<string> {
  const real = await realpath(path).catch(() => null);
  if (real) return real;
  const parent = dirname(path);
  return parent === path ? path : join(await realPath(parent), basename(path));
}
