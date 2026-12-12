// A temporary runtime of the Host under the real launcher, for the end-to-end checks of updates and
// restarts: the runtime root, the data directory and the port are its own, so the Host in use is
// not touched. It stages this working tree as the first version and runs the launcher.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connect, step, type Client } from './e2e-client.ts';

const HOST = resolve(import.meta.dirname, '..');
const NODE = [process.execPath, '--disable-warning=ExperimentalWarning'];
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));

/// `[path, text found, its replacement]`.
type Edit = [string, string, string];

/// A copy of this Host, at `copy`, with `edits` made.
function copyWith(copy: string, edits: Edit[]): string {
  for (const entry of ['src', 'bin', 'scripts', 'launcher', 'skills', 'tunnel', 'package.json', 'package-lock.json', '.npmrc']) {
    if (existsSync(join(HOST, entry))) cpSync(join(HOST, entry), join(copy, entry), { recursive: true, dereference: true });
  }
  // The app's identity, which the Host's source has beside it.
  cpSync(join(HOST, '..', 'Config', 'identity.xcconfig'), join(copy, '..', 'Config', 'identity.xcconfig'));
  for (const [path, from, to] of edits) {
    const text = readFileSync(join(copy, path), 'utf8');
    assert.ok(text.includes(from), `${path} 里找不到要改的地方`);
    writeFileSync(join(copy, path), text.replace(from, to));
  }
  return copy;
}

/// `environment` is added to the Host's, and the first version has `edits` made.
export async function startLauncher(name: string, { environment = {}, edits = [] }: { environment?: Record<string, string>; edits?: Edit[] } = {}) {
  const temporary = mkdtempSync(join(tmpdir(), `orzen-${name}-e2e-`));
  const root = join(temporary, 'runtime');
  const data = join(temporary, 'data');
  const source = join(temporary, 'source');
  const token = randomBytes(16).toString('hex');
  const port = await new Promise<number>(done => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => done(typeof address === 'object' && address ? address.port : 0));
    });
  });
  const lines: string[] = [];

  step('暂存第一个版本并启动启动器');
  const first = execFileSync(NODE[0]!, [...NODE.slice(1), join(HOST, 'scripts', 'stage-runtime.ts'), '--source', edits.length ? copyWith(join(temporary, 'first'), edits) : HOST, '--root', root],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  mkdirSync(join(root, 'launcher'), { recursive: true });
  cpSync(join(root, 'versions', first, 'launcher', 'launcher.ts'), join(root, 'launcher', 'launcher.ts'));
  execFileSync(NODE[0]!, [...NODE.slice(1), join(root, 'versions', first, 'launcher', 'launcher.ts'), '--root', root, '--install', first]);
  symlinkSync(HOST, source);
  const child = spawn(NODE[0]!, [...NODE.slice(1), join(root, 'launcher', 'launcher.ts'), '--root', root, '--prepared-timeout', '120'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, ORZEN_DATA_DIR: data, ORZEN_PORT: String(port), ORZEN_BIND_ADDRESS: '127.0.0.1', ORZEN_TOKEN: token,
      ORZEN_UPDATE_SOURCE: source, ORZEN_CHAT_ROOT: join(temporary, 'chats'), ORZEN_DEFAULT_CWD: temporary, ORZEN_HOST_NAME: `${name}-e2e`, ...environment
    }
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => lines.push(...String(chunk).split('\n').filter(Boolean)));
  }
  console.log(`  版本 ${first}，启动器进程 ${child.pid}，端口 ${port}`);

  return {
    first, data, port, token, temporary,
    /// What the launcher and the Host wrote, one JSON line each.
    lines,
    state: () => JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')) as Record<string, any>,

    /// Connects once the Host serves again and reports the update `id`, or any Host when `id` is null.
    async reconnect(id: string | null, timeoutMs = 240_000): Promise<{ client: Client; hello: Record<string, any> }> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const client = await connect(port, token).catch(() => null);
        if (client) {
          const hello = await client.call('hello', { client: 'e2e' });
          if (id === null || hello.update?.id === id) return { client, hello };
          client.socket.close();
        }
        if (Date.now() > deadline) throw new Error(`等待超时：Host 报告更新 ${id}`);
        await sleep(250);
      }
    },

    /// Asks for an update and follows its status until the Host goes away for the switch, or says the
    /// update is done without one; returns its ID and that status.
    async update(client: Client): Promise<{ id: string; done: Record<string, any> | null }> {
      const { id } = await client.call('host.update');
      let closed = false;
      const gone = new Promise<null>(done => client.socket.once('close', () => { closed = true; done(null); }));
      let shown = '';
      while (!closed) {
        const status = await Promise.race([client.call('host.updateStatus').catch(() => null), gone]);
        if (status) {
          const line = `${status.status}${status.step ? ` · ${status.step}` : ''}`;
          if (line !== shown) console.log(`  ${line}`);
          shown = line;
          if (status.status === 'failed') throw new Error(`更新失败：${status.error}`);
          if (status.status === 'done') return { id, done: status };
        }
        await sleep(100);
      }
      return { id, done: null };
    },

    /// Makes the next update's source a copy of this Host with `edits` made.
    useVariant(variant: string, edits: Edit[]): void {
      rmSync(source, { force: true });
      symlinkSync(copyWith(join(temporary, variant), edits), source);
    },

    /// Stops the launcher, and the Host with it, and takes everything temporary away.
    async stop(): Promise<void> {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise(done => child.once('exit', done));
        child.kill('SIGTERM');
        const force = setTimeout(() => child.kill('SIGKILL'), 90_000);
        await exited;
        clearTimeout(force);
      }
      rmSync(temporary, { recursive: true, force: true });
    }
  };
}
