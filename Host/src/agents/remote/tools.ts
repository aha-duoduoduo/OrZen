import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readlink, rm, stat, writeFile, glob } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { REMOTE_TOOLS_SERVER } from '../../contracts/agents.ts';
import { errorText } from '../../contracts/errors.ts';
import { alreadyRunningNote, BackgroundCommands, CUT_SHORT, movedNote } from '../background-commands.ts';
import { shellQuote } from '../process.ts';

const OUTPUT_LIMIT = 30_000;
const READ_LINES = 2_000;
const LINE_LIMIT = 2_000;
const FOUND_LIMIT = 200;
const WAIT_MS = 120_000;
const SEARCH_MS = 600_000;
const MAX_SYMLINKS = 40;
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
    description: 'Runs a shell command on the machine you work on. The working directory carries over between calls; other shell state does not. Output past 30000 characters is cut in the middle. A command still running after 120 seconds goes on in the background; with run_in_background it does from the start. Either way you are told when it ends, with its last output, also after your turn: never sleep or poll for it, and use no nohup.',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object', required: ['command'],
      properties: { command: { type: 'string' }, description: { type: 'string' }, run_in_background: { type: 'boolean', description: 'For what takes long: the call returns at once.' }, timeout: { type: 'number', description: 'Milliseconds to wait before it goes on in the background, at most and by default 120000. It is not stopped then.' } }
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
  #commands: BackgroundCommands;
  #searchMs: number;

  constructor(cwd: string, environment: () => Promise<NodeJS.ProcessEnv>, commands: BackgroundCommands, searchMs = SEARCH_MS) {
    this.#cwd = cwd;
    this.#root = cwd;
    this.#environment = environment;
    this.#commands = commands;
    this.#searchMs = searchMs;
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
    const command = String(args.command ?? '');
    const cwd = await stat(this.#cwd).then(info => info.isDirectory(), () => false) ? this.#cwd : this.#root;
    const running = this.#commands.running(command, cwd);
    if (running) return fail(alreadyRunningNote(running));
    const background = args.run_in_background === true;
    const waitMs = Math.min(Number(args.timeout) > 0 ? Number(args.timeout) : WAIT_MS, WAIT_MS);
    // Where the shell ends up, while the call still waits to know: one that went to the background
    // moves the directory for nobody.
    const place = join(tmpdir(), `orzen-cwd-${randomUUID()}`);
    await writeFile(place, '');
    const script = `${command}\n__orzen_status=$?\n[ -e ${shellQuote(place)} ] && pwd > ${shellQuote(place)} 2>/dev/null\nexit $__orzen_status`;
    let output = '';
    const said = (end: string, isError: boolean): Result => ({ content: [{ type: 'text', text: (clip(output.trimEnd()) + end).trim() || '(no output)' }], ...(isError ? { isError } : {}) });
    try {
      const environment = await this.#environment();
      const ran = await this.#commands.run({ shell: environment.SHELL || process.env.SHELL || '/bin/sh', args: ['-c'] }, script, cwd, {
        given: command, background, waitMs, env: environment, signal, onData: chunk => { output = taken(output, chunk); }
      });
      if (ran.already) return fail(alreadyRunningNote(ran.already));
      if (ran.cutShort) return said(`\n[${CUT_SHORT}]`, false);
      if (ran.moved) return said(`\n\n${movedNote(ran.moved, Math.round(waitMs / 1000), null)}`, false);
      const moved = (await readFile(place, 'utf8')).trim();
      if (moved) this.#cwd = moved;
      return said(ran.exitCode ? `\n[exit code ${ran.exitCode}]` : '', ran.exitCode !== 0);
    } catch (error) {
      if (signal.aborted) return said('\n[stopped]', true);
      if (errorText(error).startsWith('timeout:')) return said(`\n[stopped after ${waitMs} ms: a sleep does not go on in the background. You are told when your commands end; for a later check use schedule_followup]`, true);
      throw error;
    } finally {
      await rm(place, { force: true });
    }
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
    if (typeof value !== 'string' || !value) throw new Error('缺少路径');
    if (endsWithSep(value)) throw new Error(`${value} 是目录路径，不能作为文件写入`);
    if (!isAbsolute(value) && this.#cwd !== this.#root) {
      throw new Error(`The shell is in ${this.#cwd}, not the working directory ${this.#root}: give file_path as an absolute path.`);
    }
    const path = this.#path(value);
    const root = await realPath(this.#root);
    const inside = within(this.#root, path) || within(root, path);
    // Resolve uncollapsed path in POSIX left-to-right order so `..` after a symlink (including a
    // symlinked working directory) lands where the OS opens it, never collapsing across links first.
    const raw = isAbsolute(value) ? value : `${this.#cwd}${sep}${value}`;
    const real = await realPath(raw, { requireFile: true });
    if (inside && !within(root, real)) {
      throw new Error(`${value} leads through a link to ${real}, outside the working directory: give that path.`);
    }
    return real;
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
    const options = { cwd: this.#cwd, env: environment, timeout: this.#searchMs, signal };
    let ran = await run('rg', ripgrep, options);
    if (ran.missing) ran = await run('grep', plain, options);
    if (ran.missing) return fail('这台主机没有 rg 和 grep');
    if (ran.timedOut) return fail(`${clip(ran.output.trimEnd())}\n[stopped after ${this.#searchMs / 1000} seconds: what was found so far, not all. Search in a narrower path]`.trim());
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
    const take = (chunk: Buffer) => { output = taken(output, chunk); };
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

function taken(output: string, chunk: Buffer): string {
  const all = output + chunk.toString('utf8');
  return all.length > OUTPUT_LIMIT * 4 ? `${all.slice(0, OUTPUT_LIMIT)}${all.slice(-OUTPUT_LIMIT)}` : all;
}

function clip(text: string): string {
  if (text.length <= OUTPUT_LIMIT) return text;
  const part = OUTPUT_LIMIT / 2;
  return `${text.slice(0, part)}\n…[${text.length - OUTPUT_LIMIT} characters left out]…\n${text.slice(-part)}`;
}

function within(folder: string, path: string): boolean {
  const inside = relative(folder, path);
  return inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

function endsWithSep(value: string): boolean {
  return value.endsWith('/') || (sep === '\\' && value.endsWith('\\'));
}

/// Resolves every symlink component from left to right (POSIX order, without collapsing `..`
/// across symlinks before following them), including dangling links whose target does not exist
/// yet. Throws on symlink loops, unreadable components, or traversing through a non-directory.
/// When `requireFile` is set, rejects paths (including resolved symlink targets) that denote a
/// directory via a trailing separator or a final `.` / `..` segment.
async function realPath(input: string, options: { requireFile?: boolean } = {}): Promise<string> {
  const split = (value: string) => (sep === '\\' ? value.split(/[\\/]+/) : value.split('/')).filter(Boolean);
  let current = parse(input).root;
  const queue = split(input.slice(current.length));
  let links = 0;
  let missing = false;
  let mustBeDir = endsWithSep(input);
  while (queue.length) {
    const segment = queue.shift()!;
    if (segment === '.') {
      if (missing) throw Object.assign(new Error(`ENOENT: no such file or directory, '${current}'`), { code: 'ENOENT' });
      if (!queue.length) mustBeDir = true;
      continue;
    }
    if (segment === '..') {
      if (missing) throw Object.assign(new Error(`ENOENT: no such file or directory, '${current}'`), { code: 'ENOENT' });
      current = dirname(current);
      if (!queue.length) mustBeDir = true;
      continue;
    }
    const next = join(current, segment);
    if (missing) {
      current = next;
      continue;
    }
    let info;
    try {
      info = await lstat(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        missing = true;
        current = next;
        continue;
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      if (++links > MAX_SYMLINKS) throw new Error(`Too many symbolic links while resolving ${input}`);
      const target = await readlink(next);
      if (!queue.length && endsWithSep(target)) mustBeDir = true;
      const targetRoot = parse(target).root;
      if (targetRoot) {
        current = targetRoot;
        queue.unshift(...split(target.slice(targetRoot.length)));
      } else {
        queue.unshift(...split(target));
      }
      continue;
    }
    if (queue.length && !info.isDirectory()) {
      throw Object.assign(new Error(`ENOTDIR: not a directory, '${next}'`), { code: 'ENOTDIR' });
    }
    current = next;
  }
  if (options.requireFile && mustBeDir) {
    throw new Error(`${input} 是目录路径，不能作为文件写入`);
  }
  return current;
}
