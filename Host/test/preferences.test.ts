import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preferences } from '../src/extensions/preferences/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

test('the apps share settings for this machine, kept across restarts', async () => {
  const directory = temporaryDirectory();
  let host = await testHost(directory.path, [new FakeDriver()], [preferences()]);
  try {
    const phone = await connect(host.port);
    await phone.call('preferences.set', { values: { defaultAgent: 'fake', agents: { fake: { model: 'small' } } } });
    assert.deepEqual(await phone.call('preferences.set', { values: { defaultAgent: null, layout: 'compact' } }), {
      agents: { fake: { model: 'small' } }, layout: 'compact'
    });
    await assert.rejects(phone.call('preferences.set', { values: [] }), { code: 'invalid' });
    await host.close();
    host = await testHost(directory.path, [new FakeDriver()], [preferences()]);
    const mac = await connect(host.port);
    assert.deepEqual(await mac.call('preferences.get'), { agents: { fake: { model: 'small' } }, layout: 'compact' });
  } finally {
    await host.close();
    directory.remove();
  }
});

test('a shared setting changed on one device reaches the others at once', async () => {
  const directory = temporaryDirectory();
  const host = await testHost(directory.path, [new FakeDriver()], [preferences()]);
  try {
    const phone = await connect(host.port);
    const mac = await connect(host.port);
    const display = { order: ['codex', 'antigravity'], hidden: ['claude-code'], at: '2026-11-26T01:00:00Z' };
    await phone.call('preferences.set', { values: { limitsDisplay: display } });
    const told = await waitFor(() => mac.pushed.find(message => message.type === 'extension' && message.name === 'preferences' && message.event === 'changed'));
    assert.deepEqual(told.data.limitsDisplay, display);
    phone.socket.close();
    mac.socket.close();
  } finally {
    await host.close();
    directory.remove();
  }
});

test('two devices changing different settings at the same moment both keep theirs', async () => {
  const directory = temporaryDirectory();
  const host = await testHost(directory.path, [new FakeDriver()], [preferences()]);
  try {
    const phone = await connect(host.port);
    const mac = await connect(host.port);
    await phone.call('preferences.set', { values: { projectNames: { '/a': 'A' }, limitsDisplay: { hidden: ['claude'] }, defaultAgent: 'fake' } });
    await Promise.all([
      phone.call('preferences.change', { path: ['projectNames', '/b'], value: 'B' }),
      mac.call('preferences.change', { path: ['projectNames', '/c'], value: 'C' }),
      phone.call('preferences.change', { path: ['limitsDisplay', 'hidden'], add: 'codex' }),
      mac.call('preferences.change', { path: ['limitsDisplay', 'hidden'], add: 'pi' }),
      mac.call('preferences.change', { path: ['agents', 'fake', 'model'], value: 'small' })
    ]);
    assert.deepEqual(await mac.call('preferences.get'), {
      projectNames: { '/a': 'A', '/b': 'B', '/c': 'C' }, limitsDisplay: { hidden: ['claude', 'codex', 'pi'] }, defaultAgent: 'fake',
      agents: { fake: { model: 'small' } }
    });
    // Taken away, with what that leaves empty.
    await phone.call('preferences.change', { path: ['agents', 'fake', 'model'], value: null });
    await phone.call('preferences.change', { path: ['limitsDisplay', 'hidden'], remove: 'claude' });
    await phone.call('preferences.change', { path: ['limitsDisplay', 'hidden'], remove: 'codex' });
    assert.deepEqual(await phone.call('preferences.change', { path: ['limitsDisplay', 'hidden'], remove: 'pi' }), {
      projectNames: { '/a': 'A', '/b': 'B', '/c': 'C' }, defaultAgent: 'fake'
    });
    await assert.rejects(phone.call('preferences.change', { path: ['defaultAgent', 'x'], value: 1 }), { code: 'invalid' });
    await assert.rejects(phone.call('preferences.change', { path: ['projectNames'], add: '/d' }), { code: 'invalid' });
    await assert.rejects(phone.call('preferences.change', { path: [], value: 1 }), { code: 'invalid' });
    phone.socket.close();
    mac.socket.close();
  } finally {
    await host.close();
    directory.remove();
  }
});
