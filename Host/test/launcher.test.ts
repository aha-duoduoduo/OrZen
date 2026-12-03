import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, test } from 'node:test';
import { Launcher, LAUNCHER_PROTOCOL, parseState, writeState, type LauncherState } from '../launcher/launcher.ts';
import { PROGRAMS_MS, temporaryDirectory, waitFor } from './helpers.ts';

// The launcher with stand-in Hosts: each version's `bin/orzen-host` is a small Node script that
// follows the protocol as its `fake.json` says, and writes what happens to `events.log`.

type Mode = 'ok' | 'crash' | 'silent' | 'write-and-crash';

const FAKE_HOST = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const directory = path.resolve(__dirname, '..');
const version = path.basename(directory);
const root = path.resolve(directory, '..', '..');
const { mode, data } = JSON.parse(fs.readFileSync(path.join(directory, 'fake.json'), 'utf8'));
const record = (event, extra = {}) => fs.appendFileSync(path.join(root, 'events.log'), JSON.stringify({ event, version, pid: process.pid, ...extra }) + '\\n');
record('started', { protocol: process.env.ORZEN_LAUNCHER_PROTOCOL, state: process.env.ORZEN_LAUNCHER_STATE });
if (mode === 'crash') process.exit(3);
if (mode === 'write-and-crash') {
  fs.writeFileSync(path.join(data, 'host.sqlite'), 'migrated by ' + version);
  fs.writeFileSync(path.join(data, 'host.sqlite-wal'), 'wal of ' + version);
  process.exit(4);
}
process.on('SIGTERM', () => { record('stopped'); process.exit(0); });
process.on('message', message => {
  record('message', { message });
  if (message.type !== 'commit') return;
  // Asks for the update a test leaves in request.json, once.
  setInterval(() => {
    const request = path.join(root, 'request.json');
    if (!fs.existsSync(request)) return;
    fs.renameSync(request, request + '.sent');
    process.send(JSON.parse(fs.readFileSync(request + '.sent', 'utf8')));
  }, 20);
});
if (mode !== 'silent') process.send({ type: 'prepared', version });
setInterval(() => undefined, 1000);
`;

let directory: ReturnType<typeof temporaryDirectory>;
let root: string;
let data: string;
let launcher: Launcher | null;
let logs: string[];

beforeEach(() => {
  directory = temporaryDirectory();
  root = join(directory.path, 'runtime');
  data = join(directory.path, 'data');
  mkdirSync(data, { recursive: true });
  launcher = null;
  logs = [];
});

afterEach(async () => {
  await launcher?.stop();
  directory.remove();
});

function version(name: string, mode: Mode = 'ok', extra: { protocol?: number; schema?: number; complete?: boolean } = {}): string {
  const path = join(root, 'versions', name);
  mkdirSync(join(path, 'bin'), { recursive: true });
  writeFileSync(join(path, 'bin', 'orzen-host'), FAKE_HOST);
  chmodSync(join(path, 'bin', 'orzen-host'), 0o755);
  writeFileSync(join(path, 'fake.json'), JSON.stringify({ mode, data }));
  writeFileSync(join(path, 'package.json'), JSON.stringify({ name: 'fake-host', ...(extra.protocol ? { orzen: { launcherProtocol: extra.protocol } } : {}) }));
  writeFileSync(join(path, 'schema.json'), JSON.stringify({ migrations: extra.schema ?? 2 }));
  if (extra.complete !== false) writeFileSync(join(path, '.install-complete'), '');
  return name;
}

async function begin(state: Partial<LauncherState> & { current: string }, options: { preparedTimeoutMs?: number } = {}): Promise<void> {
  await writeState(join(root, 'state.json'), { previous: [], update: null, last: null, ...state });
  launcher = new Launcher({ root, dataDirectory: data, stopTimeoutMs: 2_000, log: event => logs.push(event), ...options });
  void launcher.run();
}

const state = () => parseState(readFileSync(join(root, 'state.json'), 'utf8'))!;
/// The lines the stand-ins have finished writing: one may be writing the next as this reads.
const events = (): Record<string, any>[] => existsSync(join(root, 'events.log'))
  ? readFileSync(join(root, 'events.log'), 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line))
  : [];
const seen = (event: string, name: string, type?: string) =>
  events().filter(entry => entry.event === event && entry.version === name && (!type || entry.message?.type === type)).length;
const until = <T>(check: () => T | null | undefined | false) => waitFor(check, PROGRAMS_MS);

function requestUpdate(id: string, target: string, type = 'update'): void {
  writeFileSync(join(root, 'request.json.tmp'), JSON.stringify({ type, id, version: target }));
  renameSync(join(root, 'request.json.tmp'), join(root, 'request.json'));
}

test('a Host started as usual is committed once it says it is prepared', async () => {
  await begin({ current: version('a') });
  await until(() => seen('message', 'a', 'commit'));
  const [started] = events();
  assert.equal(started?.protocol, String(LAUNCHER_PROTOCOL));
  assert.equal(started?.state, join(root, 'state.json'));
  assert.deepEqual(state(), { current: 'a', previous: [], update: null, last: null });
});

test('an update stops the old Host, tries the new one and commits it, keeping one earlier version', async () => {
  for (const name of ['p1', 'p2', 'p3']) version(name);
  await begin({ current: version('a'), previous: ['p1', 'p2', 'p3'] });
  version('b');
  await until(() => seen('message', 'a', 'commit'));
  requestUpdate('u1', 'b');
  await until(() => seen('message', 'b', 'commit'));
  assert.equal(seen('message', 'a', 'update-accepted'), 1);
  assert.equal(seen('stopped', 'a'), 1, '旧 Host 先正常关闭');
  const order = events().map(entry => `${entry.version}:${entry.event}`);
  assert.ok(order.indexOf('a:stopped') < order.indexOf('b:started'), '新版本在旧版本退出之后才启动');
  const after = state();
  assert.equal(after.current, 'b');
  assert.deepEqual(after.previous, ['a']);
  assert.equal(after.update, null);
  assert.deepEqual({ ...after.last, at: undefined }, { id: 'u1', from: 'a', to: 'b', result: 'committed', at: undefined });
  assert.ok(!existsSync(join(root, 'versions', 'p1')), '更早的版本目录删掉');
  assert.ok(existsSync(join(root, 'versions', 'a')));
});

test('a trial that exits before it is prepared is rolled back to the old version', async () => {
  await begin({ current: version('a') });
  version('b', 'crash');
  await until(() => seen('message', 'a', 'commit'));
  requestUpdate('u2', 'b');
  await until(() => state().last?.result === 'rolled-back' && seen('message', 'a', 'commit') === 2);
  assert.equal(state().current, 'a');
  assert.match(state().last!.reason!, /退出码 3/);
  assert.equal(state().update, null);
});

test('a trial that is not prepared in time is stopped and rolled back', async () => {
  await begin({ current: version('a') }, { preparedTimeoutMs: 1_000 });
  version('b', 'silent');
  await until(() => seen('message', 'a', 'commit'));
  requestUpdate('u3', 'b');
  await until(() => state().last?.result === 'rolled-back' && seen('message', 'a', 'commit') === 2);
  assert.equal(seen('stopped', 'b'), 1, '超时的试运行被结束');
  assert.match(state().last!.reason!, /1 秒内没有准备好/);
  assert.equal(state().current, 'a');
});

test('a launcher that stopped in the middle of a trial rolls it back when it starts again', async () => {
  await begin({ current: version('a') });
  version('b', 'silent');
  await until(() => seen('message', 'a', 'commit'));
  requestUpdate('u4', 'b');
  await until(() => state().update?.status === 'trial' && seen('started', 'b'));
  assert.equal(await launcher!.stop(), 0);
  assert.equal(state().update?.status, 'trial', '停下时状态留在试运行');
  launcher = new Launcher({ root, dataDirectory: data, stopTimeoutMs: 2_000, log: event => logs.push(event) });
  void launcher.run();
  await until(() => seen('message', 'a', 'commit') === 2);
  assert.equal(state().last?.result, 'rolled-back');
  assert.match(state().last!.reason!, /启动器在更新中途退出/);
  assert.equal(seen('started', 'b'), 1, '没有再试新版本');
});

test('an update to a version that needs a newer launcher, or is not complete, is refused without stopping the Host', async () => {
  await begin({ current: version('a') });
  version('b', 'ok', { protocol: LAUNCHER_PROTOCOL + 1 });
  version('c', 'ok', { complete: false });
  await until(() => seen('message', 'a', 'commit'));
  requestUpdate('u5', 'b');
  await until(() => seen('message', 'a', 'update-refused'));
  const refused = events().find(entry => entry.message?.type === 'update-refused')!;
  assert.equal(refused.message.id, 'u5');
  assert.match(refused.message.reason, new RegExp(`启动器协议 ${LAUNCHER_PROTOCOL + 1}`));
  assert.equal(state().last?.result, 'refused');
  requestUpdate('u6', 'c');
  await until(() => seen('message', 'a', 'update-refused') === 2);
  assert.match(state().last!.reason!, /没有安装完成/);
  assert.equal(seen('started', 'a'), 1, 'Host 一直在运行');
  assert.equal(seen('started', 'b') + seen('started', 'c'), 0);
});

test('a version the running Host takes on becomes current without a restart, and the folder its code is from stays', async () => {
  for (const name of ['p1', 'p2', 'p3']) version(name);
  await begin({ current: version('a'), previous: ['p1', 'p2', 'p3'] });
  await until(() => seen('message', 'a', 'commit'));
  for (const [index, name] of ['b', 'c', 'd', 'e'].entries()) {
    version(name);
    requestUpdate(`h${index}`, name, 'adopt');
    await until(() => seen('message', 'a', 'adopt-accepted') === index + 1);
  }
  const after = state();
  assert.equal(after.current, 'e');
  assert.deepEqual(after.previous, ['d']);
  assert.deepEqual({ ...after.last, at: undefined }, { id: 'h3', from: 'd', to: 'e', result: 'committed', hot: true, at: undefined });
  assert.equal(seen('started', 'a'), 1, 'Host 没有重启');
  assert.ok(existsSync(join(root, 'versions', 'a')), 'Host 运行的代码所在的版本留着');
  assert.ok(!existsSync(join(root, 'versions', 'p1')) && !existsSync(join(root, 'versions', 'c')), '更早的版本目录删掉');
  version('f', 'ok', { schema: 3 });
  requestUpdate('h4', 'f', 'adopt');
  await until(() => seen('message', 'a', 'adopt-refused'));
  assert.match(state().last!.reason!, /表结构不同/);
  assert.equal(state().current, 'e');
});

test('a new schema backs the database up first, and a rollback puts it back', async () => {
  writeFileSync(join(data, 'host.sqlite'), 'records of a');
  await begin({ current: version('a', 'ok', { schema: 2 }) });
  version('b', 'write-and-crash', { schema: 3 });
  await until(() => seen('message', 'a', 'commit'));
  requestUpdate('u7', 'b');
  await until(() => state().last?.result === 'rolled-back' && seen('message', 'a', 'commit') === 2);
  assert.ok(logs.includes('launcher.database.backed-up'));
  assert.equal(readFileSync(join(data, 'host.sqlite'), 'utf8'), 'records of a', '数据库恢复成更新前的样子');
  assert.ok(!existsSync(join(data, 'host.sqlite-wal')), '试运行写下的 WAL 删掉');
  assert.ok(!existsSync(join(root, 'backups', 'u7')), '回滚完成后备份删掉');
});

test('a committed Host that exits is started again after a pause', async () => {
  await begin({ current: version('a') });
  await until(() => seen('message', 'a', 'commit'));
  const [first] = events();
  process.kill(first!.pid, 'SIGKILL');
  await until(() => seen('message', 'a', 'commit') === 2);
  assert.ok(logs.includes('launcher.child.restarting'));
  assert.equal(state().current, 'a');
});

test('a state file that cannot be trusted stops the launcher before it starts anything', async () => {
  version('a');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'state.json'), '{"current": "a", "previous": "not a list"}');
  launcher = new Launcher({ root, dataDirectory: data, log: event => logs.push(event) });
  assert.notEqual(await launcher.run(), 0);
  assert.ok(logs.includes('launcher.state.failed'));
  assert.equal(events().length, 0);
  launcher = null;
});


test('installed under a folder whose package.json says CommonJS, as a home folder\'s may, the launcher still installs and runs', async () => {
  writeFileSync(join(directory.path, 'package.json'), JSON.stringify({ type: 'commonjs' }));
  const name = version('v1');
  const source = fileURLToPath(new URL('../launcher/launcher.ts', import.meta.url));
  // As the installers do: the version's copy installs, the one in launcher/ is what launchd runs.
  for (const folder of [join(root, 'versions', name, 'launcher'), join(root, 'launcher')]) {
    mkdirSync(folder, { recursive: true });
    copyFileSync(source, join(folder, 'launcher.ts'));
  }
  const node = [process.execPath, '--disable-warning=ExperimentalWarning'] as const;
  execFileSync(node[0], [node[1], join(root, 'versions', name, 'launcher', 'launcher.ts'), '--root', root, '--install', name], { stdio: 'pipe' });
  const running = spawn(node[0], [node[1], join(root, 'launcher', 'launcher.ts'), '--root', root], { env: { ...process.env, ORZEN_DATA_DIR: data }, stdio: ['ignore', 'ignore', 'pipe'] });
  let complaint = '';
  running.stderr.on('data', chunk => { complaint += chunk; });
  const exited = once(running, 'exit');
  try {
    const ended = await Promise.race([until(() => seen('message', name, 'commit')).then(() => null), exited]);
    assert.equal(ended, null, `启动器退出了：${complaint}`);
  } finally {
    if (running.exitCode === null && running.signalCode === null) {
      running.kill('SIGTERM');
      await exited;
    }
  }
});
