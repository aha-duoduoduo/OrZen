import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { errorText, HostError } from '../contracts/errors.ts';
import type { Log } from '../contracts/extensions.ts';
import type { CarryingApp } from '../core/mac-app.ts';
import { IDENTITY_FILE, identityFile } from '../identity.ts';
import { type Commit, recordedCommit, sourceCommit } from './version.ts';

/// This copy of the Host: `<root>/versions/<version>` when the launcher runs it.
const RUNTIME = fileURLToPath(new URL('../..', import.meta.url));

/// The machines with the Host's source, for a Host without it: whether it knows one, and a request
/// to one that is connected.
export interface Upstream {
  known(): boolean;
  fetch(path: string, signal?: AbortSignal): Promise<Response>;
}

/// A download that gets nothing for this long is given up: its connection went away under it, and
/// it would wait forever (2026-11-17: HK's waited on a link to the Mac that dropped).
const STALL_MS = 60_000;
/// How many times a download is tried before the update fails.
const DOWNLOAD_ATTEMPTS = 3;
/// How long a version that needs a restart waits for the conversations running on this Host to
/// finish before it switches anyway; and how often it looks.
const QUIET_WAIT_MS = 10 * 60_000;
const QUIET_POLL_MS = 2_000;
/// How often a Host looks whether the Mac app it came with was replaced.
const APP_POLL_MS = 10_000;

/// Where a Host fetches a version from another Host's source.
export const BUNDLE_PATH = '/v2/update-bundle';
/// What a version is made of, with the tunnel's program for the machine it goes to.
const BUNDLE_ENTRIES = ['src', 'bin', 'scripts', 'launcher', 'skills', 'package.json', 'package-lock.json', '.npmrc'];
/// What has to be the same for a version to be taken on without a restart: all of it but the
/// extensions, and the schema it brings.
const KERNEL_ENTRIES = [...BUNDLE_ENTRIES, IDENTITY_FILE, 'tunnel', 'schema.json'];
const EXTENSIONS = join('src', 'extensions');

/// How the last update ended, as the launcher recorded it in its state file.
export interface UpdateOutcome {
  id: string;
  from: string;
  to: string;
  result: 'committed' | 'rolled-back' | 'refused';
  reason?: string;
  /// Taken on without a restart: only extensions changed.
  hot?: boolean;
  at: string;
}

/// `done` is an update that ended without a restart, with how it ended; one that restarts the
/// Host is told by `hello.update` once the Host is back.
export interface UpdateStatus {
  status: 'idle' | 'staging' | 'switching' | 'done' | 'failed';
  id: string | null;
  step?: string;
  error?: string;
  outcome?: UpdateOutcome | null;
}

/// Takes on the extensions of a staged version's source folder; `failed` names those that did not
/// load, after which `revert` puts the running ones back.
export type ExtensionSwap = (source: string) => Promise<{ replaced: string[]; removed: string[]; failed: string[]; revert(): Promise<void> }>;

/// Node's IPC channel to the parent process, as `process` offers it.
export interface LauncherChannel {
  send(message: unknown, callback: (error: Error | null) => void): unknown;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'disconnect', listener: () => void): unknown;
}

/// The Host's side of the launcher's protocol (`launcher/launcher.ts`): the Host says it is
/// prepared and waits for the commit before it takes sessions back or runs tasks; it asks the
/// launcher to switch to a staged version; it ends when the launcher is gone.
export class LauncherLink {
  readonly statePath: string;
  readonly version: string;
  /// The launcher's protocol: from 2 it takes a version on without a restart (`adopt`).
  readonly protocol: number;
  #channel: LauncherChannel;
  #connected = true;
  #committed: { resolve(): void; reject(error: Error): void } | null = null;
  #answers = new Map<string, (refusal: string | null) => void>();
  #closed: (() => void)[] = [];

  /// The launcher this process runs under, or null when something else started it. The agents
  /// the Host starts do not inherit its variables: a Host they run, as tests do, is not under it.
  static fromProcess(environment: NodeJS.ProcessEnv = process.env): LauncherLink | null {
    const state = environment.ORZEN_LAUNCHER_STATE;
    const protocol = environment.ORZEN_LAUNCHER_PROTOCOL;
    delete environment.ORZEN_LAUNCHER_STATE;
    delete environment.ORZEN_LAUNCHER_PROTOCOL;
    if (!process.send || !protocol || !state) return null;
    return new LauncherLink(process as unknown as LauncherChannel, state, basename(RUNTIME), Number(protocol) || 1);
  }

  constructor(channel: LauncherChannel, statePath: string, version: string, protocol = 1) {
    this.#channel = channel;
    this.statePath = statePath;
    this.version = version;
    this.protocol = protocol;
    channel.on('message', message => this.#receive(message));
    channel.on('disconnect', () => {
      this.#connected = false;
      this.#committed?.reject(new Error('启动器已断开'));
      for (const answer of this.#answers.values()) answer('启动器已断开');
      this.#answers.clear();
      for (const listener of this.#closed) listener();
    });
  }

  /// Resolves once the launcher has recorded this version as the one to run.
  prepared(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.#connected) return reject(new Error('启动器已断开'));
      this.#committed = { resolve, reject };
      this.#send({ type: 'prepared', version: this.version });
    });
  }

  /// Asks to switch to a staged version: resolves once the launcher accepts, after which it stops
  /// this Host; rejects with the launcher's reason when it refuses.
  switchTo(id: string, version: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.#connected) return reject(new Error('启动器已断开'));
      this.#answers.set(id, refusal => (refusal === null ? resolve() : reject(new Error(refusal))));
      this.#send({ type: 'update', id, version });
    });
  }

  /// Asks the launcher to make a staged version current while this Host runs on: resolves once
  /// it is recorded, rejects with the launcher's reason.
  adopt(id: string, version: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.#connected) return reject(new Error('启动器已断开'));
      this.#answers.set(id, refusal => (refusal === null ? resolve() : reject(new Error(refusal))));
      this.#send({ type: 'adopt', id, version });
    });
  }

  /// How the last update ended; null before the first one.
  last(): UpdateOutcome | null {
    try {
      return (JSON.parse(readFileSync(this.statePath, 'utf8')) as { last?: UpdateOutcome | null }).last ?? null;
    } catch {
      return null;
    }
  }

  /// The commit of the version that is current, the one the launcher starts next.
  commit(): string | null {
    try {
      const { current } = JSON.parse(readFileSync(this.statePath, 'utf8')) as { current: string };
      return recordedCommit(join(dirname(this.statePath), 'versions', current))?.commit ?? null;
    } catch {
      return null;
    }
  }

  onClose(listener: () => void): void {
    this.#closed.push(listener);
  }

  #send(message: Record<string, unknown>): void {
    this.#channel.send(message, () => undefined);
  }

  #receive(value: unknown): void {
    const message = (value ?? {}) as Record<string, unknown>;
    if (message.type === 'commit') {
      this.#committed?.resolve();
      this.#committed = null;
      return;
    }
    const answer = this.#answers.get(String(message.id));
    const accepted = message.type === 'update-accepted' || message.type === 'adopt-accepted';
    if (!answer || (!accepted && message.type !== 'update-refused' && message.type !== 'adopt-refused')) return;
    this.#answers.delete(String(message.id));
    answer(accepted ? null : String(message.reason ?? '启动器拒绝了这次更新'));
  }
}

/// A Host's source as a compressed archive for another machine, and the commit it is at, which the
/// other machine has no repository to read.
export function sourceBundle(source: string, platform: string, arch: string): { build: string | null; stream: Readable; stop: () => void } {
  const tunnel = join('tunnel', `orzen-tunnel-${platform.replace(/\W/g, '')}-${arch.replace(/\W/g, '')}`);
  const entries = [...BUNDLE_ENTRIES, tunnel].filter(entry => existsSync(join(source, entry)));
  const flags = process.platform === 'darwin' ? ['--no-xattrs', '--no-mac-metadata'] : [];
  // The app's identity goes too, from the repository's Config/ when the source is its Host/, put
  // in bin/ (see identityFile).
  const identity = identityFile(source);
  const rename = `,^${basename(identity)}$,bin/${IDENTITY_FILE},`;
  const into = process.platform === 'darwin' ? ['-s', rename] : [`--transform=s${rename}`];
  const tar = spawn('tar', [...flags, ...into, '--exclude', '.DS_Store', '-czf', '-', '-C', source, ...entries, '-C', dirname(identity), basename(identity)],
    { env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: ['ignore', 'pipe', 'ignore'] });
  // Not started (no tar): told as the stream's error, which ends the answer.
  tar.once('error', error => tar.stdout.destroy(error));
  const commit = sourceCommit(source);
  return { build: commit ? JSON.stringify(commit) : null, stream: tar.stdout, stop: () => tar.kill() };
}

/// Whether two runtimes differ in their extensions only.
export async function sameKernel(running: string, staged: string): Promise<boolean> {
  const [first, second] = await Promise.all([kernelFiles(running), kernelFiles(staged)]);
  return first.size === second.size && [...first].every(([path, hash]) => second.get(path) === hash);
}

/// Each file of a runtime but its extensions, by path, with a hash of its contents.
async function kernelFiles(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const add = async (path: string): Promise<void> => {
    const entries = await readdir(path, { withFileTypes: true }).catch(() => null);
    if (entries) {
      for (const entry of entries) {
        const child = join(path, entry.name);
        if (entry.name !== '.DS_Store' && relative(root, child) !== EXTENSIONS) await add(child);
      }
    } else if (existsSync(path)) {
      files.set(relative(root, path), createHash('sha256').update(await readFile(path)).digest('hex'));
    }
  };
  for (const entry of KERNEL_ENTRIES) await add(join(root, entry));
  return files;
}

/// Updates the Host in use from its configured source, or one it fetches from the Host that has the
/// source: stages a new version beside this one with this version's own
/// `scripts/stage-runtime.ts`. A version that changes nothing but extensions is taken on while the
/// Host runs (`swap`), under a launcher that can record it; any other one the launcher switches to.
/// When the Mac app it came with (`app`) is replaced, the Host updates from the new one by itself,
/// and the version that starts has OrZen Host.app start again too (`startHost`).
export class Updates {
  #launcher: LauncherLink | null;
  #app: CarryingApp | null;
  #source: string | null;
  #upstream: Upstream | null;
  #swap: ExtensionSwap | null;
  #adopted: (directory: string) => void;
  #log: Log;
  #stallMs: number;
  #retryMs: number;
  #running: () => number;
  #quietWaitMs: number;
  #quietPollMs: number;
  #appPollMs: number;
  #status: UpdateStatus = { status: 'idle', id: null };
  /// The update the replaced app had this Host begin.
  #followed: string | null = null;
  #looking: NodeJS.Timeout | null = null;

  constructor({ launcher, app = null, source, upstream = null, swap = null, adopted = () => undefined, running = () => 0, log, stallMs = STALL_MS, retryMs = 2_000, quietWaitMs = QUIET_WAIT_MS, quietPollMs = QUIET_POLL_MS, appPollMs = APP_POLL_MS }: {
    launcher: LauncherLink | null; app?: CarryingApp | null; source: string | null; upstream?: Upstream | null;
    swap?: ExtensionSwap | null; adopted?: (directory: string) => void; log: Log;
    /// How many conversations have a turn running: a restart waits for them.
    running?: () => number;
    /// How long a download may go without data, and the pause before it is tried again; how long
    /// a restart waits for running conversations, and how often it looks; shorter in tests.
    stallMs?: number;
    retryMs?: number;
    quietWaitMs?: number;
    quietPollMs?: number;
    appPollMs?: number;
  }) {
    this.#launcher = launcher;
    this.#app = app;
    this.#source = source;
    this.#upstream = upstream;
    this.#swap = swap;
    this.#adopted = adopted;
    this.#log = log;
    this.#stallMs = stallMs;
    this.#retryMs = retryMs;
    this.#running = running;
    this.#quietWaitMs = quietWaitMs;
    this.#quietPollMs = quietPollMs;
    this.#appPollMs = appPollMs;
  }

  /// Run by the launcher with a source to update from: its own, or another machine's.
  get available(): boolean {
    return Boolean(this.#launcher && (this.#source || this.#upstream?.known()));
  }

  /// The commit this Host's own source is at, the version an update would bring: clients compare
  /// it with the version each Host runs. Null for a Host that fetches its versions from another.
  /// `checkout` when the source is one: the copy a Mac app carries changes with that app alone,
  /// and clients then say to update it there.
  latest(): (Commit & { checkout?: true }) | null {
    const found = this.#source ? sourceCommit(this.#source) : null;
    return found && !recordedCommit(this.#source!) ? { ...found, checkout: true } : found;
  }

  last(): UpdateOutcome | null {
    return this.#launcher?.last() ?? null;
  }

  status(): UpdateStatus {
    return { ...this.#status };
  }

  /// Starts an update in the background and returns its ID: `host.updateStatus` says `done` with
  /// the outcome when it is taken on without a restart, else `hello.update` reports it once the
  /// launcher has committed it or gone back.
  start(): { id: string } {
    const launcher = this.#launcher;
    const source = this.#source;
    if (!launcher) throw new HostError('unsupported', '这个 Host 不是由启动器运行的，不能在使用中更新');
    if (!source && !this.#upstream?.known()) throw new HostError('unsupported', '没有设置更新来源（ORZEN_UPDATE_SOURCE），也不认识有源码的主机');
    // The app, opened after the update, asks for what the Host has begun by itself.
    if (this.#updating && this.#followed && this.#followed === this.#status.id) return { id: this.#followed };
    if (this.#updating) throw new HostError('busy', '已经有一次更新在进行');
    const id = randomUUID();
    this.#status = { status: 'staging', id };
    this.#log('host.update.staging', { id, source });
    const root = dirname(launcher.statePath);
    void (async () => {
      const fetched = source ? null : await this.#fetchedTrying(id, root);
      const version = await this.#stage(id, source ?? fetched!, root).finally(() => (fetched ? rm(fetched, { recursive: true, force: true }) : undefined));
      if (await this.#takeOn(id, launcher, version, join(root, 'versions', version))) return;
      await this.#quiet(step => { this.#status = { status: 'staging', id, step }; });
      this.#status = { status: 'switching', id };
      this.#log('host.update.switching', { id, version });
      await launcher.switchTo(id, version);
    })().catch(error => {
      const message = errorText(error);
      this.#status = { status: 'failed', id, error: message };
      this.#log('host.update.failed', { id, error: message });
    });
    return { id };
  }

  /// Looks now and then whether the app was replaced, and goes over to it: with an update when the
  /// new app brings another version, then, when that took no restart, failed or there was none,
  /// with OrZen Host.app's restart alone.
  followApp(): void {
    const app = this.#app;
    const launcher = this.#launcher;
    if (!app || !launcher || this.#looking) return;
    let seen = false;
    const look = async (): Promise<void> => {
      if (this.#updating || !(await app.replaced())) {
        seen = false;
        return;
      }
      // Once more before it acts: an app copied by hand may not be there whole yet.
      if (!seen) {
        seen = true;
        return;
      }
      const brought = this.#source ? recordedCommit(this.#source)?.commit : undefined;
      if (!this.#followed && brought && brought !== launcher.commit()) {
        this.#followed = this.start().id;
        return;
      }
      await this.#quiet(() => undefined);
      if (this.#updating || !this.#looking) return;
      this.#log('host.app.restarting', { reason: 'the app was replaced' });
      app.restart();
      this.stop();
    };
    const next = () => {
      this.#looking = setTimeout(() => void look()
        .catch(error => this.#log('host.app.follow.failed', { error: errorText(error) }))
        .finally(() => { if (this.#looking) next(); }), this.#appPollMs);
      this.#looking.unref();
    };
    next();
  }

  stop(): void {
    if (this.#looking) clearTimeout(this.#looking);
    this.#looking = null;
  }

  get #updating(): boolean {
    return this.#status.status === 'staging' || this.#status.status === 'switching';
  }

  /// Takes on a version that changes nothing but extensions: swaps them, and has the launcher
  /// record the version as current. False when the version needs a restart; an extension that
  /// fails to load puts the ones before back and fails the update.
  async #takeOn(id: string, launcher: LauncherLink, version: string, directory: string): Promise<boolean> {
    if (!this.#swap || launcher.protocol < 2 || !(await sameKernel(RUNTIME, directory))) return false;
    this.#status = { status: 'switching', id, step: '换上新的扩展' };
    this.#log('host.update.swapping', { id, version });
    const swapped = await this.#swap(join(directory, 'src'));
    if (swapped.failed.length) {
      await swapped.revert();
      throw new Error(`扩展 ${swapped.failed.join('、')} 加载失败，已换回原来的`);
    }
    try {
      await launcher.adopt(id, version);
    } catch (error) {
      await swapped.revert();
      throw error;
    }
    this.#adopted(directory);
    this.#status = { status: 'done', id, outcome: launcher.last() };
    this.#log('host.update.adopted', { id, version, replaced: swapped.replaced, removed: swapped.removed });
    return true;
  }

  /// A restart ends the turns running on this Host (they go on after it, `automation`), so it waits
  /// for them to finish, at most `quietWaitMs`; the version is staged meanwhile and the Host serves.
  async #quiet(waiting: (step: string) => void): Promise<void> {
    const until = Date.now() + this.#quietWaitMs;
    let said = '';
    for (let running = this.#running(); running > 0 && Date.now() < until; running = this.#running()) {
      const step = `等 ${running} 个对话结束`;
      if (said !== step) {
        said = step;
        waiting(step);
        this.#log('host.update.waiting', { running });
      }
      await new Promise(resolve => setTimeout(resolve, this.#quietPollMs));
    }
  }

  /// The download, tried again when it breaks off: over a busy tunnel it was cut now and then, and
  /// each time someone had to start the update again (US, three times in a row, 2026-11-25). A
  /// refusal (4xx) is not tried again.
  async #fetchedTrying(id: string, root: string): Promise<string> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.#fetched(id, root, attempt);
      } catch (error) {
        if (attempt >= DOWNLOAD_ATTEMPTS || /失败（4\d\d）/.test(errorText(error))) throw error;
        this.#log('host.update.retrying', { id, attempt, error: errorText(error) });
        await new Promise(resolve => setTimeout(resolve, this.#retryMs));
      }
    }
  }

  /// The other Host's source, unpacked in a folder of the runtime's, with the commit it is at.
  async #fetched(id: string, root: string, attempt = 1): Promise<string> {
    const again = attempt > 1 ? `，第 ${attempt} 次` : '';
    this.#status = { status: 'staging', id, step: `下载新版本${again ? `（${again.slice(1)}）` : ''}` };
    const stalled = new AbortController();
    let timer = setTimeout(() => stalled.abort(), this.#stallMs);
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stalled.abort(), this.#stallMs);
    };
    // Raced with the minute as well: the other machine is asked for a ticket first, over the
    // machine connection, and that wait does not see the signal (HK, 2026-11-17: no answer came,
    // and the update stayed at 下载新版本 until the Host was restarted).
    const aborted = new Promise<never>((_resolve, reject) => stalled.signal.addEventListener('abort', () => reject(stalled.signal.reason), { once: true }));
    aborted.catch(() => {});
    const response = await Promise.race([
      this.#upstream!.fetch(`${BUNDLE_PATH}?platform=${process.platform}&arch=${process.arch}`, stalled.signal),
      aborted
    ]).catch((error: unknown) => {
      clearTimeout(timer);
      throw stalled.signal.aborted ? new Error('下载新版本时连接中断：一分钟没有收到数据') : error;
    });
    if (!response.ok || !response.body) {
      clearTimeout(timer);
      throw new Error(`下载新版本失败（${response.status}）`);
    }
    await mkdir(root, { recursive: true });
    const folder = await mkdtemp(join(root, '.bundle-'));
    try {
      await this.#unpack(id, response.body as unknown as AsyncIterable<Uint8Array>, folder, again, alive)
        .catch((error: unknown) => {
          throw stalled.signal.aborted ? new Error('下载新版本时连接中断：一分钟没有收到数据') : error;
        })
        .finally(() => clearTimeout(timer));
      const build = response.headers.get('x-orzen-build');
      if (build) await writeFile(join(folder, 'build.json'), `${build}\n`);
      return folder;
    } catch (error) {
      await rm(folder, { recursive: true, force: true });
      throw error;
    }
  }

  /// Unpacks the download into `folder` as it comes, telling in the step how much has come: a
  /// download that crawls is not one that stopped, which the minute without data catches (HK,
  /// 2026-11-17: minutes at a few kilobytes a second). Through `pipeline`, so tar stopping early
  /// fails the update with what tar said, instead of a write no one hears of or a wait for room
  /// that never comes.
  async #unpack(id: string, body: AsyncIterable<Uint8Array>, folder: string, again: string, alive: () => void): Promise<void> {
    const tar = spawn('tar', ['-xzf', '-', '-C', folder], { stdio: ['pipe', 'ignore', 'pipe'] });
    let said = '';
    tar.stderr.on('data', chunk => { said = String(chunk).trim().slice(-200); });
    const ended = new Promise<void>((resolve, reject) => {
      tar.on('error', reject);
      tar.on('close', code => (code === 0 ? resolve() : reject(new Error(`解开新版本失败：${said || code}`))));
    });
    ended.catch(() => {});
    let received = 0;
    let shown = 0;
    const counted = async function* (this: Updates, chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        alive();
        received += chunk.byteLength;
        if (received - shown >= 256 * 1024) {
          shown = received;
          this.#status = { status: 'staging', id, step: `下载新版本（${(received / 1024 / 1024).toFixed(1)} MB${again}）` };
        }
        yield chunk;
      }
    }.bind(this);
    try {
      await pipeline(body, counted, tar.stdin);
    } catch (error) {
      // tar that stopped first, its input closed under the write, says why; a download that
      // broke off says so itself.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPIPE' || code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ERR_STREAM_DESTROYED') await ended;
      tar.kill();
      throw error;
    }
    await ended;
  }

  /// Runs the staging script; each line it writes to stderr is the step it is on, or its error.
  #stage(id: string, source: string, root: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const script = join(RUNTIME, 'scripts', 'stage-runtime.ts');
      const staging = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, '--source', source, '--root', root],
        { cwd: RUNTIME, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      let partial = '';
      let said = '';
      staging.stdout.on('data', chunk => { output += String(chunk); });
      staging.stderr.on('data', chunk => {
        const lines = (partial + String(chunk)).split('\n');
        partial = lines.pop() ?? '';
        said = lines.filter(line => line.trim()).at(-1) ?? said;
        if (this.#status.id === id) this.#status = { status: 'staging', id, step: said.replace(/^暂存：/, '') };
      });
      staging.on('error', reject);
      staging.on('close', code => {
        said = partial.trim() || said;
        const version = output.trim().split('\n').at(-1);
        if (code === 0 && version) resolve(version);
        else reject(new Error(said || `暂存失败（退出码 ${code}）`));
      });
    });
  }
}
