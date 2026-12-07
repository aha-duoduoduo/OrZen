import assert from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import WebSocket from 'ws';
import { startHost, type Host } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { packageVersion } from '../src/server/version.ts';
import { connect, enrollMachines, machineConfig, signedBy, temporaryDirectory, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
const running = new Set<Host>();

beforeEach(() => { directory = temporaryDirectory(); });
afterEach(async () => {
  for (const host of running) await host.close();
  running.clear();
  directory.remove();
});

async function machine(name: string, config?: Config): Promise<Host> {
  const host = await startHost({ config: config ?? await machineConfig(join(directory.path, name), name), agents: [], log: () => undefined, version: packageVersion() });
  running.add(host);
  // Each answers what the others ask of it: who it is and what it was given.
  host.machines.handle('echo', { call: (from, method, params) => ({ here: host.info.name, from: from.name, method, params }) });
  return host;
}

const online = (host: Host, others: Host[]) => waitFor(() => others.every(other => host.machines.find(other.info.id)?.online), 10_000);

test('machines enrolled once each reach every other, and one that stops leaves the others connected', async () => {
  const [a, b, c] = [await machine('A'), await machine('B'), await machine('C')];
  enrollMachines([a, b, c]);
  await Promise.all([online(a, [b, c]), online(b, [a, c]), online(c, [a, b])]);
  assert.deepEqual(await a.machines.call(c.info.id, 'echo.who', { x: 1 }), { here: 'C', from: 'A', method: 'who', params: { x: 1 } });
  assert.deepEqual(await c.machines.call(b.info.id, 'echo.who'), { here: 'B', from: 'C', method: 'who', params: {} });
  assert.equal(a.machines.find('b')?.id, b.info.id, '按名字找，不分大小写');
  await assert.rejects(a.machines.call(b.info.id, 'nothing.here'), /不支持 nothing\.here/);

  await c.close();
  running.delete(c);
  await waitFor(() => !a.machines.find(c.info.id)?.online && !b.machines.find(c.info.id)?.online, 10_000);
  assert.equal((await a.machines.call(b.info.id, 'echo.who')).here, 'B', '另外两台照常');
});

test('a machine learns of one it was not told about from another, and of a restart, which fails what waited on the old run', async () => {
  const [a, b] = [await machine('A'), await machine('B')];
  const owner = enrollMachines([a, b]);
  await online(a, [b]);
  // Enrolled later, and told only of A: B hears of it from A.
  const c = await machine('C');
  const state = c.machines.state();
  c.machines.enroll(owner.key, signedBy(owner.privateKey, { hostId: state.hostId, name: 'C', key: state.key, issuedAt: new Date().toISOString() }),
    [{ hostId: a.info.id, name: 'A', routes: a.machines.state().routes, updatedAt: new Date().toISOString() }]);
  await Promise.all([online(c, [a, b]), online(b, [c])]);

  const restarted: string[] = [];
  a.machines.on('restarted', machine => restarted.push(machine.name));
  // A call B never answers: its handler waits until B goes.
  b.machines.handle('slow', { call: () => new Promise(() => {}) });
  const waiting = a.machines.call(b.info.id, 'slow.wait');
  const config = await machineConfig(join(directory.path, 'B'), 'B', b.port);
  await b.close();
  running.delete(b);
  const again = await machine('B', config);
  assert.equal(again.info.id, b.info.id, '同一台主机');
  await assert.rejects(waiting, /重启/);
  await online(a, [again]);
  assert.deepEqual(restarted, ['B']);
  assert.equal((await a.machines.call(b.info.id, 'echo.who')).here, 'B');
});

test('a machine the owner renames is called so by its apps and the other machines at once, keeps the name after a restart, and is still found by the old one', async () => {
  const [a, b] = [await machine('A'), await machine('B')];
  enrollMachines([a, b]);
  await online(a, [b]);
  const app = await connect(a.port);
  await assert.rejects(app.call('host.rename', { name: '  ' }), /1 到 60/);
  const renamed = await app.call('host.rename', { name: ' 书房 ' });
  assert.equal(renamed.name, '书房');
  await waitFor(() => app.pushed.some(message => message.type === 'host' && message.host.name === '书房'));
  await waitFor(() => b.machines.find(a.info.id)?.name === '书房', 10_000);
  assert.equal(b.machines.find('a')?.id, a.info.id, '按改名前的名字也找得到');
  assert.equal((await b.machines.call(a.info.id, 'echo.who')).here, '书房');
  assert.equal(a.machines.state().name, '书房');
  app.socket.close();

  // Restarted with the name it was installed with: the one the owner gave stays.
  const config = await machineConfig(join(directory.path, 'A'), 'A', a.port);
  await a.close();
  running.delete(a);
  const again = await machine('A', config);
  assert.equal(again.info.name, '书房');
  await online(b, [again]);
  assert.equal(b.machines.find(a.info.id)?.name, '书房');
});

test('only the owner\'s certificates are taken, and a revoked machine is turned away by every other', async () => {
  const [a, b, c] = [await machine('A'), await machine('B'), await machine('C')];
  const owner = enrollMachines([a, b, c]);
  await Promise.all([online(a, [b, c]), online(b, [c])]);

  // Another owner's machine is not one of these.
  const stranger = await machine('S');
  enrollMachines([stranger]);
  const socket = new WebSocket(`ws://127.0.0.1:${a.port}/v2/machines`);
  const closed = new Promise<number>(resolve => socket.once('close', code => resolve(code)));
  const challenge = await new Promise<{ challenge: { nonce: string } }>(resolve => socket.once('message', raw => resolve(JSON.parse(String(raw)))));
  socket.send(JSON.stringify({ hello: { hostId: stranger.info.id, certificate: stranger.machines.identity.certificate }, nonce: 'n', proof: stranger.machines.identity.prove(challenge.challenge.nonce, a.info.id) }));
  assert.equal(await closed, 4003);

  // Owner methods need the owner's token.
  const client = await connect(a.port);
  const revocation = signedBy(owner.privateKey, { revoked: c.info.id, at: new Date().toISOString() });
  await client.call('machines.revoke', { revocation });
  client.socket.close();
  await waitFor(() => !b.machines.find(c.info.id) && !a.machines.find(c.info.id), 10_000);
  assert.ok(b.machines.state().revoked.includes(c.info.id), '主机状态说它被移除了，客户端据此去掉它');
  await waitFor(() => !c.machines.find(a.info.id)?.online && !c.machines.find(b.info.id)?.online, 10_000);
  // It keeps trying, and each is turned away.
  await new Promise(resolve => setTimeout(resolve, 1_500));
  assert.equal(c.machines.find(a.info.id)?.online, false);
  assert.equal(c.machines.find(b.info.id)?.online, false);
});

// A client keeps a host it removed until a Host takes the revocation: one it has already is
// taken again, and one it cannot verify (a Host not enrolled yet has no owner's key) is refused,
// not answered as one it has (2026-12-07, a new Host added by its main token was sent one first).
test('a revocation a Host has is taken again, and one it cannot verify is refused', async () => {
  const [a, fresh] = [await machine('A'), await machine('N')];
  const owner = enrollMachines([a]);
  const revocation = signedBy(owner.privateKey, { revoked: 'host-taken-out', at: new Date().toISOString() });
  const client = await connect(a.port);
  await client.call('machines.revoke', { revocation });
  const again = await client.call('machines.revoke', { revocation });
  assert.ok(again.revoked.includes('host-taken-out'));
  client.socket.close();
  const unenrolled = await connect(fresh.port);
  await assert.rejects(unenrolled.call('machines.revoke', { revocation }), (error: { code?: string }) => error.code === 'invalid');
  assert.equal(fresh.machines.state().revoked.includes('host-taken-out'), false);
  unenrolled.socket.close();
});

test('two machines that connect at once keep one connection, and an HTTP ticket fetches only what machines fetch', async () => {
  const [a, b] = [await machine('A'), await machine('B')];
  enrollMachines([a, b]);
  await online(a, [b]);
  await new Promise(resolve => setTimeout(resolve, 500));
  // Calls each way go over the same connection without either dropping it.
  for (let index = 0; index < 20; index += 1) {
    await a.machines.call(b.info.id, 'echo.who', { index });
    await b.machines.call(a.info.id, 'echo.who', { index });
  }
  assert.equal(a.machines.find(b.info.id)?.online, true);
  const ticket = await a.machines.call<string>(b.info.id, 'machines.ticket');
  const attachments = await fetch(`http://127.0.0.1:${b.port}/v2/attachments/x`, { headers: { authorization: `Bearer ${ticket}` } });
  assert.equal(attachments.status, 401, '票据不能取附件');
  const bundle = await fetch(`http://127.0.0.1:${b.port}/v2/update-bundle`, { headers: { authorization: `Bearer ${ticket}` } });
  assert.equal(bundle.status, 404, '票据能取更新包，这台没有源码');
});
