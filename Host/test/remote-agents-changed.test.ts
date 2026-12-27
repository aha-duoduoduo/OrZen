import assert from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { startHost } from '../src/app.ts';
import { compactionOptions } from '../src/agents/compaction.ts';
import { borrowable } from '../src/agents/remote/choice.ts';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { DEFAULT_PERMISSION_OPTION } from '../src/contracts/agents.ts';
import { packageVersion } from '../src/server/version.ts';
import { connect, enrollMachines, FakeDriver, freePort, machineConfig, temporaryDirectory, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;

beforeEach(() => { directory = temporaryDirectory(); });
afterEach(() => directory.remove());

const environment = async () => ({ ...process.env, SHELL: '/bin/sh' });

// 2026-12-26: DSM borrowed Antigravity from Mac; DSM updated first and Mac updated and restarted
// last. Connected clients had cached the old agent list (5-minute refresh interval) and never
// learned that Mac now offered compaction options because RemoteDriver cleared its cache on peer
// reconnect without pushing agents.changed.
test('a borrower notifies connected clients when its lender restarts with updated options, and stays quiet when using a local agent', async () => {
  const lenderPort = await freePort();
  const lenderDir = join(directory.path, 'mac');
  const dsmDir = join(directory.path, 'dsm');
  const permissionOption = {
    key: DEFAULT_PERMISSION_OPTION, label: '默认权限', type: 'choice' as const, default: 'bypassPermissions',
    choices: [{ value: 'bypassPermissions', label: '完全放开' }]
  };

  const makeLender = async (withCompaction: boolean) => {
    const agy = Object.assign(new FakeDriver('antigravity'), {
      name: 'Antigravity', lends: true,
      capabilities: withCompaction ? { compactAt: true } : {},
      options: withCompaction ? [permissionOption, ...compactionOptions()] : [permissionOption]
    });
    const localOnly = Object.assign(new FakeDriver('codex'), { name: 'Codex', lends: true });
    return startHost({
      config: await machineConfig(lenderDir, 'Mac', lenderPort),
      agents: [agy, localOnly], remote: { runs: [agy, localOnly] }, log: () => undefined, version: packageVersion()
    });
  };

  let lender = await makeLender(false);
  const missingLocal = Object.assign(new FakeDriver('antigravity'), { name: 'Antigravity', statusOverride: { available: false } });
  const borrowedAgy = borrowable(missingLocal, new RemoteDriver({ agent: 'antigravity', name: 'Antigravity', environment, log: () => undefined }));
  const presentLocal = Object.assign(new FakeDriver('codex'), { name: 'Codex' });
  const localCodex = borrowable(presentLocal, new RemoteDriver({ agent: 'codex', name: 'Codex', environment, log: () => undefined }));

  const borrower = await startHost({
    config: await machineConfig(dsmDir, 'DSM'),
    agents: [borrowedAgy, localCodex], remote: { uses: [borrowedAgy, localCodex] }, log: () => undefined, version: packageVersion()
  });
  const owner = enrollMachines([lender, borrower]);
  await waitFor(() => borrower.machines.find(lender.info.id)?.online);

  const client = await connect(borrower.port);
  try {
    // Initial fetch before Mac updates: Antigravity is borrowed from Mac with only the permission option.
    const before = await client.call('agents.list', {});
    const beforeAgy = (before.agents as any[]).find(agent => agent.id === 'antigravity');
    assert.equal(beforeAgy?.available, true);
    assert.deepEqual((beforeAgy?.options ?? []).map((option: any) => option.key), [DEFAULT_PERMISSION_OPTION]);

    // Mac updates (now offering compaction options) and restarts.
    await lender.close();
    await waitFor(() => !borrower.machines.find(lender.info.id)?.online);
    const seenBeforeOnline = client.pushed.length;

    lender = await makeLender(true);
    enrollMachines([lender, borrower], owner);
    await waitFor(() => borrower.machines.find(lender.info.id)?.online);

    // Connected client must receive an agents.changed push without waiting 5 minutes.
    await waitFor(() => client.pushed.slice(seenBeforeOnline).some(event => event.type === 'extension' && event.name === 'agents' && event.event === 'changed'));

    const after = await client.call('agents.list', { known: before.tag });
    const afterAgy = (after.agents as any[]).find(agent => agent.id === 'antigravity');
    assert.deepEqual((afterAgy?.options ?? []).map((option: any) => option.key), [
      DEFAULT_PERMISSION_OPTION, 'compactAt', 'coordinatorCompactAt'
    ]);
  } finally {
    client.socket.close();
    await Promise.all([lender.close(), borrower.close()]);
  }
});

test('a host using its own local agent does not push agents.changed when another machine reconnects', async () => {
  const peerPort = await freePort();
  const peerDir = join(directory.path, 'peer');
  const hereDir = join(directory.path, 'here');

  const makePeer = async () => {
    const codex = Object.assign(new FakeDriver('codex'), { name: 'Codex', lends: true });
    return startHost({
      config: await machineConfig(peerDir, 'Peer', peerPort),
      agents: [codex], remote: { runs: [codex] }, log: () => undefined, version: packageVersion()
    });
  };

  let peer = await makePeer();
  const localCodex = borrowable(
    Object.assign(new FakeDriver('codex'), { name: 'Codex' }),
    new RemoteDriver({ agent: 'codex', name: 'Codex', environment, log: () => undefined })
  );
  const here = await startHost({
    config: await machineConfig(hereDir, 'Here'),
    agents: [localCodex], remote: { uses: [localCodex] }, log: () => undefined, version: packageVersion()
  });
  const owner = enrollMachines([peer, here]);
  await waitFor(() => here.machines.find(peer.info.id)?.online);

  const client = await connect(here.port);
  try {
    await client.call('agents.list', {});
    const mark = client.pushed.length;
    await peer.close();
    await waitFor(() => !here.machines.find(peer.info.id)?.online);
    peer = await makePeer();
    enrollMachines([peer, here], owner);
    await waitFor(() => here.machines.find(peer.info.id)?.online);
    await new Promise(resolve => setTimeout(resolve, 100));
    const pushed = client.pushed.slice(mark).filter(event => event.type === 'extension' && event.name === 'agents' && event.event === 'changed');
    assert.equal(pushed.length, 0);
  } finally {
    client.socket.close();
    await Promise.all([peer.close(), here.close()]);
  }
});
