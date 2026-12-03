// The launcher: launchd or systemd runs it, and it runs the Host. A new version of the Host
// starts on trial and becomes the current one only once it says it is prepared; a trial that
// exits or takes too long is stopped and the old version starts again. The launcher has to work
// with every version of the Host, so it uses Node's own modules only and none of the Host's code.
//
//   node --disable-warning=ExperimentalWarning <root>/launcher/launcher.ts --root <root> [--prepared-timeout <seconds>]
//   node --disable-warning=ExperimentalWarning <root>/versions/<version>/launcher/launcher.ts --root <root> --install <version>
//
// Layout of <root>: `versions/<version>/` (complete runtimes, never changed once staged),
// `launcher/launcher.ts`, `state.json`, and `backups/<update>/` while an update that changes the
// database's schema is on trial. See docs/host-updates.md.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { platform } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/// The version of the messages between the launcher and the Host. A Host whose `package.json`
/// asks for a newer one (`orzen.launcherProtocol`) is refused until the launcher is reinstalled.
/// 2 adds `adopt`: a version whose kernel is the running one's becomes current without a restart.
export const LAUNCHER_PROTOCOL = 2;
const DATABASE_FILES = ['host.sqlite', 'host.sqlite-wal', 'host.sqlite-shm'];
/// Earlier versions kept to go back to by hand; an update that fails goes back on its own.
const KEEP_PREVIOUS = 1;
const MAX_RESTART_DELAY_MS = 30_000;
/// A Host that ran this long after its commit counts as healthy: its next restart waits 1 s again.
const HEALTHY_AFTER_MS = 60_000;
/// Exit code when the state cannot be trusted or the current version is missing (EX_CONFIG).
const CONFIG_ERROR = 78;

export interface PendingUpdate {
  id: string;
  from: string;
  to: string;
  status: 'stopping' | 'trial';
  startedAt: string;
  reason?: string;
}

export interface UpdateOutcome {
  id: string;
  from: string;
  to: string;
  result: 'committed' | 'rolled-back' | 'refused';
  reason?: string;
  /// Taken on by the running Host without a restart (`adopt`).
  hot?: boolean;
  at: string;
}

export interface LauncherState {
  current: string;
  /// Earlier versions, latest first, kept to go back to.
  previous: string[];
  update: PendingUpdate | null;
  last: UpdateOutcome | null;
}

export type Log = (event: string, details?: Record<string, unknown>) => void;

export interface LauncherOptions {
  root: string;
  /// Where the Host keeps `host.sqlite`; by default where the Host's config puts it.
  dataDirectory?: string;
  /// How long a starting Host has to say it is prepared.
  preparedTimeoutMs?: number;
  /// How long a Host asked to stop has before it is killed.
  stopTimeoutMs?: number;
  log?: Log;
}

interface Child {
  version: string;
  role: 'active' | 'trial';
  process: ChildProcess;
  exited: Promise<string>;
  committedAt: number | null;
  timer: NodeJS.Timeout | null;
}

const log: Log = (event, details = {}) => {
  const line = JSON.stringify({ time: new Date().toISOString(), event, ...details });
  if (event.endsWith('failed') || event.endsWith('error')) console.error(line);
  else console.log(line);
};

const now = () => new Date().toISOString();
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const validVersion = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w.+-]+$/.test(value) && value !== '.' && value !== '..';
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const optionalText = (value: unknown) => value === undefined || typeof value === 'string';

/// The state as written, or null when it is not one the launcher can trust.
export function parseState(raw: string): LauncherState | null {
  let value: Record<string, any>;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || !validVersion(value.current)) return null;
  if (!Array.isArray(value.previous) || !value.previous.every(validVersion)) return null;
  const update = value.update;
  if (update !== null && !(update && text(update.id) && validVersion(update.from) && validVersion(update.to)
    && ['stopping', 'trial'].includes(update.status) && text(update.startedAt) && optionalText(update.reason))) return null;
  const last = value.last;
  if (last !== null && !(last && text(last.id) && text(last.from) && text(last.to)
    && ['committed', 'rolled-back', 'refused'].includes(last.result) && text(last.at) && optionalText(last.reason))) return null;
  return { current: value.current, previous: value.previous, update, last };
}

/// Replaces the state file so that a crash leaves either the old state or the new one.
export async function writeState(path: string, state: LauncherState): Promise<void> {
  const directory = resolve(path, '..');
  const temporary = join(directory, `.state.json.${process.pid}.tmp`);
  const handle = await open(temporary, 'w', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temporary, path);
  await syncPath(directory);
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/// Copies a file, as a clone where the file system can (APFS, btrfs, XFS), and flushes it.
async function copyDurably(from: string, to: string): Promise<void> {
  const args = platform() === 'darwin' ? ['-c', from, to] : platform() === 'linux' ? ['--reflink=auto', from, to] : null;
  const cloned = args && await new Promise<boolean>(done => execFile('cp', args, error => done(!error)));
  if (!cloned) await copyFile(from, to);
  const handle = await open(to, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/// Where the Host keeps its data: the install scripts put the runtime in the data folder, the one
/// `Host/src/config.ts` defaults to.
export function defaultDataDirectory(root: string, environment: NodeJS.ProcessEnv = process.env): string {
  return resolve(environment.ORZEN_DATA_DIR ?? dirname(root));
}

export class Launcher {
  readonly root: string;
  #options: Required<Omit<LauncherOptions, 'root'>>;
  #state!: LauncherState;
  #child: Child | null = null;
  #queue: Promise<void> = Promise.resolve();
  #stopping = false;
  #restart: NodeJS.Timeout | null = null;
  #delay = 1_000;
  #finish!: (code: number) => void;
  #finished = new Promise<number>(done => { this.#finish = done; });

  constructor(options: LauncherOptions) {
    this.root = resolve(options.root);
    this.#options = {
      dataDirectory: options.dataDirectory ?? defaultDataDirectory(options.root),
      preparedTimeoutMs: options.preparedTimeoutMs ?? 180_000,
      stopTimeoutMs: options.stopTimeoutMs ?? 60_000,
      log: options.log ?? log
    };
  }

  get statePath(): string {
    return join(this.root, 'state.json');
  }

  /// Runs the Host until the launcher is stopped; returns the exit code.
  async run(): Promise<number> {
    const raw = await readFile(this.statePath, 'utf8').catch(() => null);
    const state = raw === null ? null : parseState(raw);
    if (!state) {
      this.#options.log('launcher.state.failed', { path: this.statePath, reason: raw === null ? '状态文件不存在' : '状态文件无效', hint: '不猜测要启动哪个版本：修好状态文件或重新运行安装脚本' });
      return CONFIG_ERROR;
    }
    this.#state = state;
    this.#enqueue(() => this.#boot());
    return this.#finished;
  }

  /// Passes the signal to the Host, waits for it to exit (killing it after the stop timeout) and
  /// for any step under way to finish, then ends `run`.
  async stop(signal: NodeJS.Signals = 'SIGTERM'): Promise<number> {
    if (this.#stopping) return this.#finished;
    this.#stopping = true;
    this.#options.log('launcher.stopping', { signal });
    if (this.#restart) clearTimeout(this.#restart);
    if (this.#child) await this.#terminate(this.#child, signal);
    await this.#queue;
    this.#finish(0);
    return this.#finished;
  }

  #enqueue(step: () => Promise<void>): void {
    this.#queue = this.#queue.then(step).catch(error => {
      this.#options.log('launcher.step.failed', { error: message(error) });
      void this.#fail();
    });
  }

  /// Something the launcher cannot go on from, such as a state file it cannot write.
  async #fail(): Promise<void> {
    if (this.#stopping) return;
    this.#stopping = true;
    if (this.#child) await this.#terminate(this.#child, 'SIGTERM');
    this.#finish(1);
  }

  #version(version: string): string {
    return join(this.root, 'versions', version);
  }

  #complete(version: string): boolean {
    return existsSync(join(this.#version(version), '.install-complete'));
  }

  async #save(state: LauncherState): Promise<void> {
    await writeState(this.statePath, state);
    this.#state = state;
  }

  async #boot(): Promise<void> {
    const update = this.#state.update;
    if (update) await this.#rollBack(update, '启动器在更新中途退出');
    await rm(join(this.root, 'backups'), { recursive: true, force: true });
    await this.#start(this.#state.current, 'active');
  }

  async #start(version: string, role: Child['role']): Promise<void> {
    this.#restart = null;
    if (this.#stopping) return;
    if (!this.#complete(version)) {
      this.#options.log('launcher.version.failed', { version, reason: '版本目录不存在或没有安装完成' });
      this.#stopping = true;
      this.#finish(CONFIG_ERROR);
      return;
    }
    const directory = this.#version(version);
    const spawned = spawn(join(directory, 'bin', 'orzen-host'), [], {
      cwd: directory,
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, ORZEN_LAUNCHER_STATE: this.statePath, ORZEN_LAUNCHER_PROTOCOL: String(LAUNCHER_PROTOCOL) }
    });
    let exited!: (how: string) => void;
    const child: Child = { version, role, process: spawned, exited: new Promise(done => { exited = done; }), committedAt: null, timer: null };
    let ended = false;
    const end = (how: string) => {
      if (ended) return;
      ended = true;
      if (child.timer) clearTimeout(child.timer);
      exited(how);
      this.#enqueue(() => this.#exited(child, how));
    };
    spawned.on('exit', (code, signal) => end(code !== null ? `退出码 ${code}` : `信号 ${signal}`));
    spawned.on('error', error => end(`无法启动：${error.message}`));
    spawned.on('message', received => this.#enqueue(() => this.#received(child, received)));
    child.timer = setTimeout(() => this.#enqueue(() => this.#timedOut(child)), this.#options.preparedTimeoutMs);
    this.#child = child;
    this.#options.log('launcher.child.started', { version, role, pid: spawned.pid });
  }

  #send(child: Child, value: Record<string, unknown>): void {
    if (child.process.connected) child.process.send(value, () => undefined);
  }

  async #terminate(child: Child, signal: NodeJS.Signals): Promise<string> {
    if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill(signal);
    const force = setTimeout(() => child.process.kill('SIGKILL'), this.#options.stopTimeoutMs);
    try {
      return await child.exited;
    } finally {
      clearTimeout(force);
    }
  }

  async #received(child: Child, value: unknown): Promise<void> {
    if (child !== this.#child || this.#stopping || !value || typeof value !== 'object') return;
    const received = value as Record<string, unknown>;
    if (received.type === 'prepared') await this.#prepared(child, received);
    else if (received.type === 'update' || received.type === 'adopt') await this.#switchRequested(child, received.type, String(received.id ?? ''), received.version);
  }

  async #prepared(child: Child, received: Record<string, unknown>): Promise<void> {
    if (child.committedAt !== null) return;
    if (child.timer) clearTimeout(child.timer);
    const update = this.#state.update;
    if (child.role === 'trial' && update) {
      if (received.version !== child.version) {
        this.#child = null;
        await this.#terminate(child, 'SIGTERM');
        await this.#rollBack(update, `试运行报告的版本 ${String(received.version)} 不是 ${child.version}`);
        await this.#start(this.#state.current, 'active');
        return;
      }
      await this.#commit(update.id, update.from, update.to);
      child.role = 'active';
      this.#options.log('launcher.update.committed', { id: update.id, from: update.from, to: update.to });
      // What is left over is only disk space: it must not stop a committed Host.
      await rm(join(this.root, 'backups', update.id), { recursive: true, force: true })
        .then(() => pruneVersions(this.root, this.#state))
        .catch(error => this.#options.log('launcher.prune.failed', { error: message(error) }));
    }
    child.committedAt = Date.now();
    this.#send(child, { type: 'commit' });
    this.#options.log('launcher.child.committed', { version: child.version, pid: child.process.pid });
  }

  /// A running Host asks to switch to a staged version: by restarting on it (`update`), or by
  /// making it current while the Host, having taken on its extensions, keeps running (`adopt`).
  /// A refusal is recorded and answered.
  async #switchRequested(child: Child, kind: 'update' | 'adopt', id: string, version: unknown): Promise<void> {
    const from = this.#state.current;
    const refuse = async (reason: string) => {
      await this.#save({ ...this.#state, last: { id, from, to: String(version), result: 'refused', reason, at: now() } });
      this.#send(child, { type: `${kind}-refused`, id, reason });
      this.#options.log(`launcher.${kind}.refused`, { id, to: version, reason });
    };
    if (!id) return refuse('更新请求缺少编号');
    if (child.role !== 'active' || child.committedAt === null || this.#state.update) return refuse('Host 还没有启动完成，或另一次更新还没有结束');
    if (!validVersion(version) || !this.#complete(version)) return refuse(`版本 ${String(version)} 不存在或没有安装完成`);
    if (version === from) return refuse('已经在运行这个版本');
    if (kind === 'update') await this.#update(child, id, from, version, refuse);
    else await this.#adopt(child, id, from, version, refuse);
  }

  async #update(child: Child, id: string, from: string, version: string, refuse: (reason: string) => Promise<void>): Promise<void> {
    let protocol: number;
    try {
      const manifest = JSON.parse(await readFile(join(this.#version(version), 'package.json'), 'utf8')) as { orzen?: { launcherProtocol?: number } };
      protocol = manifest.orzen?.launcherProtocol ?? 1;
    } catch (error) {
      return refuse(`读不了新版本的 package.json：${message(error)}`);
    }
    if (protocol > LAUNCHER_PROTOCOL) {
      return refuse(`新版本需要启动器协议 ${protocol}，正在运行的启动器是 ${LAUNCHER_PROTOCOL}：先在这台机器上重新运行安装脚本更新启动器`);
    }
    const schema = this.#schema(from);
    const backup = schema === null || schema !== this.#schema(version);
    if (backup) {
      const shortage = await this.#spaceShortage().catch(error => `无法确认磁盘空间：${message(error)}`);
      if (shortage) return refuse(shortage);
    }
    const update: PendingUpdate = { id, from, to: version, status: 'stopping', startedAt: now() };
    await this.#save({ ...this.#state, update });
    this.#send(child, { type: 'update-accepted', id });
    this.#options.log('launcher.update.accepted', { id, from, to: version, backup });
    this.#child = null;
    await this.#terminate(child, 'SIGTERM');
    if (this.#stopping) return;
    if (backup) {
      try {
        await this.#backUp(id);
      } catch (error) {
        await this.#rollBack(update, `备份数据库失败：${message(error)}`);
        await this.#start(this.#state.current, 'active');
        return;
      }
    }
    await this.#save({ ...this.#state, update: { ...update, status: 'trial' } });
    await this.#start(version, 'trial');
  }

  /// The Host has taken on the version's extensions, and the rest of the version is the code it
  /// runs. A restart then starts that version; the folder the Host's code came from is kept while
  /// it runs.
  async #adopt(child: Child, id: string, from: string, version: string, refuse: (reason: string) => Promise<void>): Promise<void> {
    if (this.#schema(from) === null || this.#schema(from) !== this.#schema(version)) return refuse('两个版本的表结构不同，要重启才能换');
    await this.#commit(id, from, version, true);
    // Pruned before the Host hears of it, as a version it stages next would otherwise be pruned too.
    await pruneVersions(this.root, this.#state, child.version)
      .catch(error => this.#options.log('launcher.prune.failed', { error: message(error) }));
    this.#send(child, { type: 'adopt-accepted', id });
    this.#options.log('launcher.adopt.committed', { id, from, to: version, running: child.version });
  }

  /// `to` becomes the current version, and the one it replaces the first of those kept to go back to.
  async #commit(id: string, from: string, to: string, hot?: true): Promise<void> {
    const previous = [from, ...this.#state.previous.filter(version => version !== from && version !== to)];
    await this.#save({
      current: to,
      previous: previous.slice(0, KEEP_PREVIOUS),
      update: null,
      last: { id, from, to, result: 'committed', ...(hot ? { hot } : {}), at: now() }
    });
  }

  /// The migrations a version brings, as its `schema.json` says; null when it does not say.
  #schema(version: string): string | null {
    try {
      return JSON.stringify(JSON.parse(readFileSync(join(this.#version(version), 'schema.json'), 'utf8')));
    } catch {
      return null;
    }
  }

  async #timedOut(child: Child): Promise<void> {
    if (child !== this.#child || child.committedAt !== null || this.#stopping) return;
    this.#child = null;
    const seconds = Math.round(this.#options.preparedTimeoutMs / 1000);
    this.#options.log('launcher.child.timeout', { version: child.version, role: child.role, seconds });
    await this.#terminate(child, 'SIGTERM');
    if (this.#stopping) return;
    if (child.role === 'trial' && this.#state.update) {
      await this.#rollBack(this.#state.update, `试运行在 ${seconds} 秒内没有准备好`);
      await this.#start(this.#state.current, 'active');
    } else {
      this.#scheduleRestart(child);
    }
  }

  async #exited(child: Child, how: string): Promise<void> {
    if (child !== this.#child) return;
    this.#child = null;
    if (this.#stopping) return;
    this.#options.log('launcher.child.exited', { version: child.version, role: child.role, how, committed: child.committedAt !== null });
    if (child.role === 'trial' && this.#state.update) {
      await this.#rollBack(this.#state.update, `试运行在准备好之前退出（${how}）`);
      await this.#start(this.#state.current, 'active');
      return;
    }
    this.#scheduleRestart(child);
  }

  /// Starts the current version again after 1, 2, 4… up to 30 seconds; a Host that had been
  /// running for a while starts again after 1.
  #scheduleRestart(child: Child): void {
    if (child.committedAt !== null && Date.now() - child.committedAt >= HEALTHY_AFTER_MS) this.#delay = 1_000;
    const delay = this.#delay;
    this.#delay = Math.min(this.#delay * 2, MAX_RESTART_DELAY_MS);
    this.#options.log('launcher.child.restarting', { version: this.#state.current, delayMs: delay });
    this.#restart = setTimeout(() => this.#enqueue(() => this.#start(this.#state.current, 'active')), delay);
  }

  /// Puts the database back as it was before the trial, when it was backed up, and records the
  /// update as rolled back. The version to start is still the current one.
  async #rollBack(update: PendingUpdate, reason: string): Promise<void> {
    const backup = join(this.root, 'backups', update.id);
    const restored = existsSync(backup);
    if (restored) {
      for (const name of DATABASE_FILES) {
        const live = join(this.#options.dataDirectory, name);
        if (existsSync(join(backup, name))) await copyDurably(join(backup, name), live);
        else await rm(live, { force: true });
      }
      await syncPath(this.#options.dataDirectory);
    }
    await this.#save({
      ...this.#state, update: null,
      last: { id: update.id, from: update.from, to: update.to, result: 'rolled-back', reason, at: now() }
    });
    await rm(backup, { recursive: true, force: true });
    this.#options.log('launcher.update.rolled-back', { id: update.id, from: update.from, to: update.to, reason, restored });
  }

  async #databaseFiles(): Promise<{ name: string; size: number }[]> {
    const files = await Promise.all(DATABASE_FILES.map(async name =>
      ({ name, size: (await stat(join(this.#options.dataDirectory, name)).catch(() => null))?.size ?? -1 })));
    return files.filter(file => file.size >= 0);
  }

  /// Why the database cannot be backed up for lack of space, checked before the Host is stopped.
  /// A clone takes almost nothing, but a full copy is what the check makes room for.
  async #spaceShortage(): Promise<string | null> {
    const directory = join(this.root, 'backups');
    await mkdir(directory, { recursive: true });
    const size = (await this.#databaseFiles()).reduce((total, file) => total + file.size, 0);
    const { bavail, bsize } = await statfs(directory);
    const free = bavail * bsize;
    const needed = Math.ceil(size * 1.1) + 64 * 1024 * 1024;
    if (free >= needed) return null;
    const mb = (bytes: number) => Math.ceil(bytes / 1024 / 1024);
    return `磁盘空间不够在更新前备份数据库：需要 ${mb(needed)} MB，可用 ${mb(free)} MB。Host 没有停止`;
  }

  /// Copies the database while no Host has it open. The copy becomes the backup only when complete.
  async #backUp(id: string): Promise<void> {
    const directory = join(this.root, 'backups');
    const partial = join(directory, `${id}.partial`);
    await rm(partial, { recursive: true, force: true });
    await mkdir(partial, { recursive: true });
    for (const file of await this.#databaseFiles()) await copyDurably(join(this.#options.dataDirectory, file.name), join(partial, file.name));
    await syncPath(partial);
    await rename(partial, join(directory, id));
    await syncPath(directory);
    this.#options.log('launcher.database.backed-up', { id });
  }
}

/// Removes the versions the state no longer names, and the one the running Host's code is from.
async function pruneVersions(root: string, state: LauncherState, running?: string): Promise<void> {
  const keep = new Set([state.current, ...state.previous, ...(state.update ? [state.update.to] : []), ...(running ? [running] : [])]);
  const entries = await readdir(join(root, 'versions')).catch(() => [] as string[]);
  for (const entry of entries) {
    if (!keep.has(entry) && !entry.startsWith('.')) await rm(join(root, 'versions', entry), { recursive: true, force: true });
  }
}

/// `<root>/launcher/package.json`, saying the launcher is an ES module. Node takes the nearest
/// package.json above a file: without this one, that is whatever a folder above the runtime has,
/// as a home folder's from `npm init`, which now writes "type": "commonjs", and the launcher then
/// cannot load. The install writes it, and the Host on start for runtimes installed before.
export async function markLauncherModule(root: string): Promise<void> {
  const path = join(root, 'launcher', 'package.json');
  if (existsSync(path)) return;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, '{ "type": "module" }\n');
}

/// Makes a staged version the current one, for the install scripts while the service is stopped.
/// An update the stopped launcher left half done stays in the state, so the next start rolls it
/// back (restoring its database backup) before starting this version.
export async function install(root: string, version: string): Promise<void> {
  if (!validVersion(version) || !existsSync(join(root, 'versions', version, '.install-complete'))) {
    throw new Error(`版本 ${version} 不存在或没有安装完成`);
  }
  const path = join(root, 'state.json');
  const raw = await readFile(path, 'utf8').catch(() => null);
  const existing = raw === null ? null : parseState(raw);
  if (raw !== null && !existing) console.error('原来的状态文件无效，换成新的');
  const previous = existing ? [existing.current, ...existing.previous] : [];
  const kept = [...new Set(previous)].filter(entry => entry !== version && existsSync(join(root, 'versions', entry, '.install-complete')));
  const state: LauncherState = { current: version, previous: kept.slice(0, KEEP_PREVIOUS), update: existing?.update ?? null, last: existing?.last ?? null };
  await writeState(path, state);
  await pruneVersions(root, state);
  await markLauncherModule(root);
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function main(args: string[]): Promise<number> {
  const root = option(args, '--root');
  if (!root) {
    console.error('用法：launcher.ts --root <运行时目录> [--prepared-timeout <秒>] | --install <版本>');
    return 64;
  }
  const version = option(args, '--install');
  if (version) {
    await install(resolve(root), version);
    return 0;
  }
  const seconds = Number(option(args, '--prepared-timeout') ?? 180);
  const launcher = new Launcher({ root, preparedTimeoutMs: (Number.isFinite(seconds) && seconds > 0 ? seconds : 180) * 1000 });
  process.on('SIGTERM', () => void launcher.stop('SIGTERM'));
  process.on('SIGINT', () => void launcher.stop('SIGINT'));
  return launcher.run();
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(code => process.exit(code), error => {
    console.error(message(error));
    process.exit(1);
  });
}
