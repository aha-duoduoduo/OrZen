import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import {
  connect, deviceCertificate, enrollMachines, FakeDriver, machineConfig, openSession, ownerKey, revocation, temporaryDirectory, testHost, waitFor
} from './helpers.ts';
import { startHost } from '../src/app.ts';
import { packageVersion } from '../src/server/version.ts';
import { routes } from '../src/server/devices.ts';
import { hostname } from 'node:os';

let directory: ReturnType<typeof temporaryDirectory>;
let driver: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = new FakeDriver();
  host = await testHost(directory.path, [driver]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

test('a device with the owner\'s certificate gets a token by signing what the Host gives it, does what the owner does, and is cut off when taken out', async () => {
  const owner = enrollMachines([host]);
  const device = deviceCertificate(owner, { name: '我的 iPhone', platform: 'iOS' });
  const { status, body } = await openSession(host.port, device);
  assert.equal(status, 201);
  assert.equal(body.host.id, host.info.id);

  const phone = await connect(host.port, body.token);
  await phone.call('hello', { client: '冒充的名字' });
  const sent = await phone.call('message.send', { requestId: 'r', create: { agent: 'fake', kind: 'chat' }, text: '从手机发' });
  assert.deepEqual(host.store.turn(sent.turnId)?.from, { kind: 'user', client: '我的 iPhone', deviceId: device.deviceId });
  const listed = await phone.call('devices.list');
  assert.deepEqual(listed.devices.map((entry: { name: string; lastSeenAt: string | null }) => [entry.name, Boolean(entry.lastSeenAt)]), [['我的 iPhone', true]], '主人的设备可以管理设备');
  assert.ok(!JSON.stringify(listed).includes(body.token), '只保存令牌的摘要');

  const closed = new Promise(resolve => phone.socket.once('close', (code: number) => resolve(code)));
  // From another of the owner's devices: the one taken out is cut off before it would hear back.
  const other = await connect(host.port);
  await other.call('machines.revoke', { revocation: revocation(host, device.deviceId) });
  other.socket.close();
  assert.equal(await closed, 4001);
  await assert.rejects(connect(host.port, body.token), /401/);
  assert.equal((await openSession(host.port, device)).status, 403, '撤销以后证书也不认');
});

test('a certificate from another key, a value signed for another Host or used twice, or a Host not enrolled is refused', async () => {
  const post = (body: unknown) => fetch(`http://127.0.0.1:${host.port}/v2/session`, { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await post({})).status, 409, '没登记的电脑不认证书');
  const owner = enrollMachines([host]);
  assert.equal((await openSession(host.port, deviceCertificate(ownerKey()))).status, 403, '别人的主人密钥签的');
  const device = deviceCertificate(owner);
  const { nonce } = await (await post({})).json() as { nonce: string };
  const wrong = generateKeyPairSync('ed25519').privateKey;
  assert.equal((await openSession(host.port, { ...device, privateKey: wrong })).status, 403, '签名不是这台设备的');
  assert.equal((await post({ certificate: device.certificate, nonce: 'made-up', proof: 'x' })).status, 408);
  assert.equal((await post({ certificate: device.certificate, nonce, proof: 'x' })).status, 403);
  assert.equal((await post({ certificate: device.certificate, nonce, proof: 'x' })).status, 408, '一个值只能用一次');
});

test('a device taken out on one machine is refused by the others it is passed on to', async () => {
  const start = async (name: string) => startHost({ config: await machineConfig(join(directory.path, name), name), agents: [], log: () => undefined, version: packageVersion() });
  const [a, b] = [await start('A'), await start('B')];
  try {
    const owner = enrollMachines([a, b]);
    await waitFor(() => a.machines.find(b.info.id)?.online, 10_000);
    const device = deviceCertificate(owner);
    assert.equal((await openSession(b.port, device)).status, 201);
    a.machines.revoke(revocation(a, device.deviceId));
    await waitFor(async () => (await openSession(b.port, device)).status === 403, 10_000);
  } finally {
    await a.close();
    await b.close();
  }
});

/// A device paired with this Host before certificates, as Hosts kept it then: its token.
function paired(on: Host, fields: Record<string, unknown> = {}): { id: string; token: string } {
  const id = randomBytes(8).toString('hex');
  const token = randomBytes(32).toString('base64url');
  on.store.write(tx => tx.setState('host', 'devices', id, {
    id, name: 'iPhone', platform: 'ios', createdAt: '2026-10-28T00:00:00.000Z', lastSeenAt: null,
    tokenHash: createHash('sha256').update(token).digest('hex'), ...fields
  }));
  return { id, token };
}

/// The certificate traded as the apps do, with the token the device had from pairing.
async function trade(port: number, device: ReturnType<typeof deviceCertificate>, previous: string): Promise<string> {
  const post = (body: unknown) => fetch(`http://127.0.0.1:${port}/v2/session`, { method: 'POST', body: JSON.stringify(body) });
  const { nonce, hostId } = await (await post({})).json() as { nonce: string; hostId: string };
  const proof = sign(null, Buffer.from(`orzen-machines/1:${nonce}:${hostId}`), device.privateKey).toString('base64url');
  const response = await post({ certificate: device.certificate, nonce, proof, previous });
  assert.equal(response.status, 201);
  return ((await response.json()) as { token: string }).token;
}

test('a device paired before certificates trades its token for its certificate\'s; the paired record goes once the new token is used', async () => {
  const owner = enrollMachines([host]);
  const old = paired(host);
  const device = deviceCertificate(owner, { name: 'iPhone' });

  const before = await connect(host.port, old.token);
  assert.equal((await before.call('hello')).device, old.id, '电脑说出这个令牌是哪台设备的');
  before.socket.close();

  // Lost before the app kept it: the paired token still answers, and trading again works.
  await trade(host.port, device, old.token);
  const again = await connect(host.port, old.token);
  assert.equal((await again.call('hello')).device, old.id);
  again.socket.close();
  const token = await trade(host.port, device, old.token);

  const after = await connect(host.port, token);
  assert.equal((await after.call('hello')).device, device.deviceId);
  const ids = (await after.call('devices.list')).devices.map((entry: { id: string }) => entry.id);
  assert.deepEqual(ids, [device.deviceId], '配对的那条在新令牌用上以后删掉');
  after.socket.close();
  await assert.rejects(connect(host.port, old.token), /401/);
});

test('a device taken out goes from the list, and ones a Host kept marked as taken out are dropped as it starts', async () => {
  const kept = paired(host, { revokedAt: '2026-11-01T00:00:00.000Z' });
  const owner = enrollMachines([host]);
  const device = deviceCertificate(owner);
  await openSession(host.port, device);
  const other = await connect(host.port);
  await other.call('machines.revoke', { revocation: revocation(host, device.deviceId) });
  assert.deepEqual((await other.call('devices.list')).devices.map((entry: { id: string }) => entry.id), [kept.id], '作废的那台删掉');
  other.socket.close();
  await host.close();
  host = await testHost(directory.path, [driver]);
  assert.ok(!host.store.states('host', 'devices').some((entry: any) => entry.id === kept.id), '以前标为作废的记录启动时删掉');
});

test('a Host tells only its addresses on the network it is on, not those of proxies, VPNs, its own links or virtual machines', async () => {
  // As a Mac told a friend's phone (2026-12-07): Clash's interface and its range, Tailscale's, one
  // the system gave itself, a virtual machine's network.
  const entry = (address: string, internal = false) => ({ address, family: 'IPv4' as const, internal, netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: null });
  const told = routes([], 8766, '0.0.0.0', {
    lo0: [entry('127.0.0.1', true)],
    en0: [entry('192.168.0.12')],
    utun4: [entry('10.251.1.1')],
    utun5: [entry('198.18.0.1')],
    utun6: [entry('100.101.1.2')],
    en5: [entry('169.254.20.7')],
    bridge100: [entry('192.168.64.1')],
    eth1: [entry('10.0.3.4')]
  });
  assert.deepEqual(told, [`ws://${hostname()}:8766`, 'ws://192.168.0.12:8766', 'ws://10.0.3.4:8766']);
});
