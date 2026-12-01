import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commands } from '../src/extensions/commands/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost } from './helpers.ts';

test('the slash commands the user starts turns with are kept by agent, a path at the start is not one', async () => {
  const directory = temporaryDirectory();
  const driver = new FakeDriver();
  const host = await testHost(directory.path, [driver], [commands()]);
  try {
    const phone = await connect(host.port);
    const before = Date.now();
    const sent = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '/compact' });
    driver.latest.end();
    await host.service.send({ requestId: 'r2', from: { kind: 'user' }, conversationId: sent.conversationId, text: '/Users/me/a.png 看看这张图' });
    driver.latest.end();
    await host.service.send({ requestId: 'r3', from: { kind: 'user' }, conversationId: sent.conversationId, text: '/review 只看限流' });
    const { used } = await phone.call('commands.recent', { agent: 'fake' });
    assert.deepEqual(Object.keys(used).sort(), ['compact', 'review']);
    assert.ok(used.compact >= before && used.review >= used.compact);
    assert.deepEqual(await phone.call('commands.recent', { agent: 'other' }), { used: {} });
    await assert.rejects(phone.call('commands.recent', {}), { code: 'invalid' });
  } finally {
    await host.close();
    directory.remove();
  }
});
