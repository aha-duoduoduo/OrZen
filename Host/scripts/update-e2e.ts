// End-to-end check of updating the Host while it runs, with no agent. Everything is temporary:
// the runtime root, the data directory and the port, so the Host in use is not touched. It stages
// this working tree as the first version and runs the launcher. It updates to a copy that changes
// only an extension, which the Host takes on without a restart; to a copy that changes the
// kernel, which the launcher switches to; and to a copy that adds a migration and fails before
// it is prepared, after which the launcher goes back with the database as it was.
//
//   node --disable-warning=ExperimentalWarning scripts/update-e2e.ts
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { connect, step, type Client } from './e2e-client.ts';

const HOST = resolve(import.meta.dirname, '..');
const NODE = [process.execPath, '--disable-warning=ExperimentalWarning'];
const temporary = mkdtempSync(join(tmpdir(), 'orzen-update-e2e-'));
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
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
const state = () => JSON.parse(readFileSync(join(root, 'state.json'), 'utf8')) as Record<string, any>;
const stage = (from: string) => execFileSync(NODE[0]!, [...NODE.slice(1), join(HOST, 'scripts', 'stage-runtime.ts'), '--source', from, '--root', root],
  { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

/// Connects once the Host serves again and reports the update `id`, or any Host when `id` is null.
async function reconnect(id: string | null, timeoutMs = 240_000): Promise<{ client: Client; hello: Record<string, any> }> {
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
}

/// Asks for an update and follows its status until the Host goes away for the switch, or says the
/// update is done without one; returns its ID and that status.
async function update(client: Client): Promise<{ id: string; done: Record<string, any> | null }> {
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
}

/// A copy of this Host with `edits` made: [path, text found, its replacement].
function variant(name: string, edits: [string, string, string][]): string {
  const copy = join(temporary, name);
  for (const entry of ['src', 'bin', 'scripts', 'launcher', 'package.json', 'package-lock.json', '.npmrc']) {
    if (existsSync(join(HOST, entry))) cpSync(join(HOST, entry), join(copy, entry), { recursive: true });
  }
  for (const [path, from, to] of edits) {
    const text = readFileSync(join(copy, path), 'utf8');
    assert.ok(text.includes(from), `${path} 里找不到要改的地方`);
    writeFileSync(join(copy, path), text.replace(from, to));
  }
  return copy;
}

function useSource(path: string): void {
  rmSync(source, { force: true });
  symlinkSync(path, source);
}

const launcher = (() => {
  step('暂存第一个版本并启动启动器');
  const first = stage(HOST);
  mkdirSync(join(root, 'launcher'), { recursive: true });
  cpSync(join(root, 'versions', first, 'launcher', 'launcher.ts'), join(root, 'launcher', 'launcher.ts'));
  execFileSync(NODE[0]!, [...NODE.slice(1), join(root, 'versions', first, 'launcher', 'launcher.ts'), '--root', root, '--install', first]);
  symlinkSync(HOST, source);
  const child = spawn(NODE[0]!, [...NODE.slice(1), join(root, 'launcher', 'launcher.ts'), '--root', root, '--prepared-timeout', '120'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, ORZEN_DATA_DIR: data, ORZEN_PORT: String(port), ORZEN_BIND_ADDRESS: '127.0.0.1', ORZEN_TOKEN: token,
      ORZEN_UPDATE_SOURCE: source, ORZEN_CHAT_ROOT: join(temporary, 'chats'), ORZEN_DEFAULT_CWD: temporary, ORZEN_HOST_NAME: 'update-e2e'
    }
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => lines.push(...String(chunk).split('\n').filter(Boolean)));
  }
  console.log(`  版本 ${first}，启动器进程 ${child.pid}，端口 ${port}`);
  return { child, first };
})();

try {
  let { client, hello } = await reconnect(null);
  assert.equal(hello.update, null);
  assert.equal(hello.updates, true, '在启动器下且有更新来源');
  console.log(`  Host ${hello.host.version} 已提交，当前版本 ${state().current}`);

  step('只改了扩展的版本：不重启，换上新的扩展');
  const starts = () => lines.filter(line => line.includes('"launcher.child.started"')).length;
  const startsBefore = starts();
  useSource(variant('extension-only', [['src/extensions/titles/index.ts', "description: '用模型给新对话起标题'", "description: 'update-e2e 换上的标题扩展'"]]));
  const hot = await update(client);
  assert.ok(hot.done, '没有断开连接');
  assert.equal(hot.done.outcome.result, 'committed');
  assert.equal(hot.done.outcome.hot, true);
  assert.equal(state().current, hot.done.outcome.to);
  assert.equal(starts(), startsBefore, 'Host 没有重启');
  const { extensions } = await client.call('extensions.list');
  assert.equal(extensions.find((entry: { name: string }) => entry.name === 'titles').description, 'update-e2e 换上的标题扩展');
  assert.equal((await client.call('hello', { client: 'e2e' })).update.id, hot.id);
  console.log(`  已换上 ${hot.done.outcome.to}，没有重启`);

  step('改了内核的版本：切换并重启');
  useSource(variant('kernel', [['src/app.ts', 'export const PROTOCOL_VERSION = 1;', 'export const PROTOCOL_VERSION = 1; // update-e2e']]));
  const started = Date.now();
  const { id } = await update(client);
  const down = Date.now();
  ({ client, hello } = await reconnect(id));
  const back = Date.now();
  assert.equal(hello.update.result, 'committed', JSON.stringify(hello.update));
  assert.equal(hello.update.hot, undefined);
  assert.equal(state().current, hello.update.to);
  assert.deepEqual(state().previous, [hot.done.outcome.to, launcher.first]);
  const second = hello.update.to as string;
  console.log(`  已提交 ${second}；暂存与切换共 ${back - started} 毫秒，其中连不上 ${back - down} 毫秒`);

  step('更新到一个加了表、在准备好之前出错的版本');
  const before = new DatabaseSync(join(data, 'host.sqlite'), { readOnly: true });
  const schema = Number((before.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  before.close();
  useSource(variant('broken', [
    ['src/store/database.ts', '\n];\n', ",\n  'CREATE TABLE update_e2e_trial (id INTEGER)'\n];\n"],
    ['src/app.ts', 'await launcher.prepared();', "throw new Error('update-e2e：这个版本在准备好之前出错');"]
  ]));
  const { id: broken } = await update(client);
  ({ client, hello } = await reconnect(broken));
  assert.equal(hello.update.result, 'rolled-back', JSON.stringify(hello.update));
  assert.match(hello.update.reason, /退出码 1/);
  assert.equal(state().current, second, '仍在上一个版本');
  assert.ok(lines.some(line => line.includes('launcher.database.backed-up')), '表结构变了，先备份');
  const after = new DatabaseSync(join(data, 'host.sqlite'), { readOnly: true });
  assert.equal(Number((after.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), schema, '数据库恢复成更新前的版本');
  assert.equal(after.prepare("SELECT name FROM sqlite_master WHERE name = 'update_e2e_trial'").get(), undefined);
  after.close();
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  console.log(`  已回滚：${hello.update.reason}；仍在 ${state().current}，表结构 ${schema}`);
  client.socket.close();
  step('启动器的记录');
  for (const line of lines.filter(entry => entry.startsWith('{') && entry.includes('"launcher.'))) {
    const { event, version, role, to, reason, how } = JSON.parse(line) as Record<string, string | undefined>;
    console.log(`  ${event} ${[version ?? to, role, how ?? reason].filter(Boolean).join(' · ')}`);
  }
  console.log('\n全部通过');
} catch (error) {
  console.error(lines.filter(line => /launcher\.|host\.(update|committed|stopping)|Error|错/.test(line)).slice(-40).join('\n'));
  throw error;
} finally {
  if (launcher.child.exitCode === null && launcher.child.signalCode === null) {
    const exited = new Promise(done => launcher.child.once('exit', done));
    launcher.child.kill('SIGTERM');
    const force = setTimeout(() => launcher.child.kill('SIGKILL'), 90_000);
    await exited;
    clearTimeout(force);
  }
  rmSync(temporary, { recursive: true, force: true });
}
