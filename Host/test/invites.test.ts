import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Host } from '../src/app.ts';
import { startHost } from '../src/app.ts';
import type { MachineHandlers, MachineNetwork } from '../src/contracts/machines.ts';
import { Invites } from '../src/server/invites.ts';
import { packageVersion } from '../src/server/version.ts';
import { connect, deviceCertificate, enrollMachines, machineConfig, openSession, ownerKey, signedBy, temporaryDirectory, waitFor } from './helpers.ts';

const inviteId = () => randomBytes(32).toString('base64url');

/// `count` Hosts, each a machine of its own; the callback takes as many as it asked for.
async function machines(count: number, run: (hosts: [Host, Host, Host]) => Promise<void>): Promise<void> {
  const directory = temporaryDirectory();
  const hosts: Host[] = [];
  try {
    for (const name of ['A', 'B', 'C'].slice(0, count)) {
      hosts.push(await startHost({ config: await machineConfig(join(directory.path, name), name), agents: [], log: () => undefined, version: packageVersion() }));
    }
    await run(hosts as [Host, Host, Host]);
  } finally {
    for (const host of hosts) await host.close();
    directory.remove();
  }
}

/// Once `to` has every one-way note `from` sent before: a round trip over the same peer connection.
async function notesArrived(from: Host, to: Host): Promise<void> {
  const stop = to.machines.handle('invite-test', { call: () => true });
  try { await from.machines.call(to.info.id, 'invite-test.ready', {}); } finally { stop(); }
}

const redeem = (host: Host, id: string, claim?: string) => fetch(`http://127.0.0.1:${host.port}/v2/invite`, {
  method: 'POST', body: JSON.stringify({ id, claim })
});

test('an invitation left on the machines is taken once, from any of them, after the device that left it is gone', async () => {
  await machines(2, async ([a, b]) => {
    enrollMachines([a, b]);
    await waitFor(() => a.machines.find(b.info.id)?.online, 10_000);
    const id = inviteId();
    // The device inviting leaves it on every machine it reaches, then goes.
    for (const host of [a, b]) {
      const device = await connect(host.port);
      const { expiresAt } = await device.call('devices.invite', { id, blob: 'sealed' });
      assert.ok(Date.parse(expiresAt) - Date.now() > 9 * 60_000);
      device.socket.close();
    }
    const taken = await redeem(b, id);
    assert.equal(taken.status, 200);
    const body = await taken.json() as { blob: string; host: { id: string } };
    assert.deepEqual([body.blob, body.host.id], ['sealed', b.info.id]);
    assert.equal((await redeem(b, id)).status, 404, '只能取一次');
    // The other machine was told it was taken.
    await notesArrived(b, a);
    assert.equal((await redeem(a, id)).status, 404);
  });
});

test('a lost invitation response can be read again only by its original claimant and from the host that accepted it', async () => {
  await machines(2, async ([a, b]) => {
    enrollMachines([a, b]);
    await waitFor(() => a.machines.find(b.info.id)?.online, 10_000);
    const id = inviteId();
    const claim = randomBytes(32).toString('base64url');
    for (const host of [a, b]) {
      const owner = await connect(host.port);
      await owner.call('devices.invite', { id, blob: 'sealed' });
      owner.socket.close();
    }
    const dropped = await redeem(a, id, claim);
    assert.equal(dropped.status, 200);
    await dropped.body?.cancel(); // The client did not receive the sealed invitation.
    const wrong = randomBytes(32).toString('base64url');
    assert.equal((await redeem(a, id, wrong)).status, 404);
    const response = await redeem(a, id, claim);
    assert.equal(response.status, 200);
    assert.equal((await response.json() as { blob: string }).blob, 'sealed');
    // A freshly opened connection to the other host cannot claim the same invitation again.
    await notesArrived(a, b);
    assert.equal((await redeem(b, id, claim)).status, 404);
  });
});

test('an invitation holds ten minutes, under an id long enough', async () => {
  let now = Date.now();
  const network: MachineNetwork = {
    id: 'here', name: '这台', list: () => [], find: () => null, ready: async () => false, call: async () => undefined as never, note: () => undefined,
    handle: (_namespace: string, _handlers: MachineHandlers) => () => undefined, on: () => () => undefined, fetch: async () => new Response()
  };
  const invites = new Invites(network, () => now);
  const id = inviteId();
  assert.throws(() => invites.deposit('short', 'sealed'), { code: 'invalid' });
  invites.deposit(id, 'sealed');
  const claim = randomBytes(32).toString('base64url');
  assert.equal(invites.redeem(id, claim), 'sealed');
  now += 10 * 60_000 + 1;
  assert.throws(() => invites.redeem(id, claim), { code: 'not_found' }, '十分钟后过期');
});

test('two owners made one: the machines of both reach each other, and the devices of the one handing over still come in', async () => {
  await machines(3, async ([a, b, c]) => {
    const kept = enrollMachines([a, b]);
    const handing = enrollMachines([c]);
    const phone = deviceCertificate(handing, { name: '旧组的手机' });
    assert.equal((await openSession(a.port, phone)).status, 403, '合并前另一个主人的设备进不来');

    const body = { from: handing.key, to: kept.key, at: new Date().toISOString() };
    const { payload, signature } = signedBy(handing.privateKey, body);
    const countersignature = signedBy(kept.privateKey, body).signature;
    // One key alone cannot claim the other's machines.
    const forged = { payload, signature, countersignature: signedBy(ownerKey().privateKey, body).signature };
    const owner = await connect(c.port);
    await assert.rejects(owner.call('machines.handover', { handover: forged, machines: [] }), { code: 'invalid' });

    const directory = [a, b].map(host => ({ hostId: host.info.id, name: host.info.name, routes: host.machines.state().routes, updatedAt: new Date().toISOString() }));
    const state = await owner.call('machines.handover', { handover: { payload, signature, countersignature }, machines: directory });
    owner.socket.close();
    assert.equal(state.owner, Buffer.from(kept.key, 'base64').toString('base64url'));
    // C now reaches A and B by the certificate the old key signed; they learn of the handover from it.
    await waitFor(() => a.machines.find(c.info.id)?.online && b.machines.find(c.info.id)?.online, 15_000);
    assert.equal((await openSession(a.port, phone)).status, 201, '旧组的设备不用重新加入');
    assert.equal((await openSession(c.port, deviceCertificate(kept))).status, 201);
  });
});
