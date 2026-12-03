import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { startHost } from '../src/app.ts';
import { packageVersion } from '../src/server/version.ts';
import type { Extension } from '../src/contracts/extensions.ts';
import { LauncherLink, Updates } from '../src/server/updates.ts';
import { connect, enrollMachines, FakeDriver, machineConfig, ownerDevice, temporaryDirectory, testConfig, testHost, waitFor } from './helpers.ts';

// The Host's side of the launcher: the gate it waits at for the commit, and what it reports.


/// The launcher's end of the IPC channel: what the Host sent, and a way to answer.
class FakeChannel extends EventEmitter {
  readonly sent: Record<string, unknown>[] = [];
  send(message: unknown, callback: (error: Error | null) => void): boolean {
    this.sent.push(message as Record<string, unknown>);
    callback(null);
    return true;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('没有端口'))));
    });
  });
}

test('under the launcher the Host serves nobody and runs no task until it is committed', async () => {
  const directory = temporaryDirectory();
  const driver = new FakeDriver();

  const ran: string[] = [];
  const probe: Extension = {
    name: 'probe',
    setup(api) {
      api.tasks.handle('run', async () => {
        ran.push('run');
        return { status: 'done' };
      });
      api.tasks.schedule({ kind: 'run', key: 'once' });
    }
  };
  const statePath = join(directory.path, 'state.json');
  const last = { id: 'u1', from: 'v1', to: 'v2', result: 'committed', at: '2026-10-29T00:00:00.000Z' };
  writeFileSync(statePath, JSON.stringify({ current: 'v2', previous: ['v1'], update: null, last }));
  const channel = new FakeChannel();
  const port = await freePort();
  const starting = startHost({
    config: { ...testConfig(directory.path), port }, agents: [driver], extensions: [probe], log: () => undefined,
    version: packageVersion(), launcher: new LauncherLink(channel, statePath, 'v2')
  });
  try {
    assert.deepEqual(await waitFor(() => channel.sent.find(message => message.type === 'prepared')), { type: 'prepared', version: 'v2' });
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 503);
    assert.equal((await health.json() as { status: string }).status, 'starting');
    await assert.rejects(connect(port), /503/);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(ran, [], '没有运行任务');

    channel.emit('message', { type: 'commit' });
    await starting;
    await waitFor(() => ran.length === 1);
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
    const client = await connect(port);
    const hello = await client.call('hello');
    assert.deepEqual(hello.update, last, 'hello 带上最近一次更新');
    assert.equal(hello.updates, false, '没有更新来源');
    await assert.rejects(client.call('host.update'), (error: Error & { code?: string }) => error.code === 'unsupported');
    client.socket.close();
  } finally {
    await (await starting).close();
    directory.remove();
  }
});

test('a Host not run by the launcher cannot update itself, and has no update to report', async () => {
  const directory = temporaryDirectory();
  const host = await testHost(directory.path, [new FakeDriver()]);
  try {
    const client = await connect(host.port);
    const hello = await client.call('hello');
    assert.equal(hello.update, null);
    assert.equal(hello.updates, false);
    assert.equal(hello.latest, null, '没有来源，也就说不出新版本');
    await assert.rejects(client.call('host.update'), (error: Error & { code?: string }) => error.code === 'unsupported');
    assert.deepEqual(await client.call('host.updateStatus'), { status: 'idle', id: null });
    client.socket.close();
  } finally {
    await host.close();
    directory.remove();
  }
});

test('a Host gives its source only to the machines that update from it, with the tunnel for theirs and the identity', async () => {
  const directory = temporaryDirectory();
  const source = join(directory.path, 'source');
  mkdirSync(join(source, 'src'), { recursive: true });
  mkdirSync(join(source, 'tunnel'));
  writeFileSync(join(source, 'src', 'main.ts'), 'x');
  writeFileSync(join(source, 'package.json'), '{}');
  writeFileSync(join(source, 'secret.env'), 'x');
  writeFileSync(join(source, 'tunnel', 'orzen-tunnel-linux-x64'), 'mine');
  writeFileSync(join(source, 'tunnel', 'orzen-tunnel-linux-arm64'), 'other');
  // As in the repository: the identity in Config/ beside Host/.
  mkdirSync(join(directory.path, 'Config'));
  writeFileSync(join(directory.path, 'Config', 'identity.xcconfig'), 'ORZEN_HOST_PORT = 1\n');
  const host = await startHost({ config: { ...await machineConfig(join(directory.path, 'mac'), 'Mac'), updateSource: source, token: 'owner' }, agents: [new FakeDriver()], extensions: [], log: () => undefined });
  const other = await startHost({ config: await machineConfig(join(directory.path, 'hk'), 'HK'), agents: [new FakeDriver()], extensions: [], log: () => undefined });
  try {
    const path = '/v2/update-bundle?platform=linux&arch=x64';
    const get = (token: string) => fetch(`http://127.0.0.1:${host.port}${path}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal((await get('wrong')).status, 401);
    assert.equal((await get(await ownerDevice(host))).status, 401, '设备拿不到，只给主机');
    enrollMachines([host, other]);
    await waitFor(() => other.machines.find(host.info.id)?.online && other.machines.find(host.info.id)?.source, 10_000);
    const response = await other.machines.fetch(host.info.id, path);
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    const unpacked = join(directory.path, 'unpacked');
    mkdirSync(unpacked);
    execFileSync('tar', ['-xzf', '-', '-C', unpacked], { input: bytes });
    assert.equal(readFileSync(join(unpacked, 'src', 'main.ts'), 'utf8'), 'x');
    assert.equal(readFileSync(join(unpacked, 'tunnel', 'orzen-tunnel-linux-x64'), 'utf8'), 'mine');
    assert.equal(existsSync(join(unpacked, 'tunnel', 'orzen-tunnel-linux-arm64')), false, '只带这台主机的隧道程序');
    assert.equal(existsSync(join(unpacked, 'secret.env')), false, '只带 Host 的文件');
    assert.equal(readFileSync(join(unpacked, 'bin', 'identity.xcconfig'), 'utf8'), 'ORZEN_HOST_PORT = 1\n', '带着身份设置，放在 bin/');

    // The version an update brings is the source's: told on hello, and asked again later.
    writeFileSync(join(source, 'build.json'), JSON.stringify({ commit: 'aaaa1111', date: '2026-12-03' }));
    const client = await connect(host.port, 'owner');
    assert.deepEqual((await client.call('hello')).latest, { commit: 'aaaa1111', date: '2026-12-03' });
    writeFileSync(join(source, 'build.json'), JSON.stringify({ commit: 'bbbb2222', date: '2026-12-04' }));
    assert.deepEqual(await client.call('host.latest'), { latest: { commit: 'bbbb2222', date: '2026-12-04' } });
    client.socket.close();
  } finally {
    await other.close();
    await host.close();
    directory.remove();
  }
});

test('an update gives up when the machine with the source never answers, not only when its download stalls', async () => {
  const directory = temporaryDirectory();
  try {
    const statePath = join(directory.path, 'runtime', 'state.json');
    mkdirSync(join(directory.path, 'runtime'), { recursive: true });
    const events: string[] = [];
    const updates = new Updates({
      launcher: new LauncherLink(new FakeChannel() as never, statePath, 'v2'), source: null,
      // The ticket asked of the other machine first: its answer never comes.
      upstream: { known: () => true, fetch: () => new Promise<Response>(() => {}) },
      log: event => { events.push(event); }, stallMs: 50, retryMs: 10
    });
    const { id } = updates.start();
    await waitFor(() => updates.status().status === 'failed');
    assert.deepEqual(updates.status(), { status: 'failed', id, error: '下载新版本时连接中断：一分钟没有收到数据' });
    assert.ok(events.includes('host.update.failed'));
  } finally {
    directory.remove();
  }
});

test('a download cut off is tried again, three times in all, and a refusal is not', async () => {
  const directory = temporaryDirectory();
  try {
    mkdirSync(join(directory.path, 'runtime'), { recursive: true });
    const run = async (answers: (() => Promise<Response>)[]) => {
      const events: string[] = [];
      let calls = 0;
      const updates = new Updates({
        launcher: new LauncherLink(new FakeChannel() as never, join(directory.path, 'runtime', 'state.json'), 'v2'), source: null,
        upstream: { known: () => true, fetch: () => answers[Math.min(calls++, answers.length - 1)]!() },
        log: event => { events.push(event); }, stallMs: 1_000, retryMs: 10
      });
      updates.start();
      await waitFor(() => updates.status().status === 'failed');
      return { calls, retried: events.filter(event => event === 'host.update.retrying').length, error: (updates.status() as { error?: string }).error };
    };
    // As the tunnel cut it: the connection ends mid-way.
    const cut = () => Promise.reject(new TypeError('terminated'));
    const refused = () => Promise.resolve(new Response('', { status: 404 }));
    assert.deepEqual(await run([cut, cut, refused]), { calls: 3, retried: 2, error: '下载新版本失败（404）' });
    assert.deepEqual(await run([cut, cut, cut, cut]), { calls: 3, retried: 2, error: 'terminated' });
    assert.deepEqual(await run([refused]), { calls: 1, retried: 0, error: '下载新版本失败（404）' });
  } finally {
    directory.remove();
  }
});

test('a download tar cannot unpack fails the update with what tar said, while the rest is still coming', async () => {
  const directory = temporaryDirectory();
  try {
    mkdirSync(join(directory.path, 'runtime'), { recursive: true });
    const chunk = new Uint8Array(64 * 1024).fill(7);
    const body = () => {
      let sent = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent++ >= 256) return controller.close();
          controller.enqueue(chunk);
        }
      });
    };
    const updates = new Updates({
      launcher: new LauncherLink(new FakeChannel() as never, join(directory.path, 'runtime', 'state.json'), 'v2'), source: null,
      upstream: { known: () => true, fetch: async () => new Response(body()) },
      log: () => undefined, stallMs: 5_000, retryMs: 10
    });
    updates.start();
    await waitFor(() => updates.status().status === 'failed', 10_000);
    assert.match((updates.status() as { error?: string }).error ?? '', /解开新版本失败/);
  } finally {
    directory.remove();
  }
});
