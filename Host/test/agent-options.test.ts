import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultPermissionOption } from '../src/agents/permissions.ts';
import type { SettingSpec } from '../src/contracts/extensions.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

/// An adapter with a switch for how it runs its agent, as Claude Code's for the name it gives.
class OptionDriver extends FakeDriver {
  readonly options: SettingSpec[] = [{ key: 'fix', label: '修复', type: 'boolean', default: true }];
  given: Record<string, unknown>[] = [];
  configure(values: Record<string, unknown>): void {
    this.given.push(values);
  }
}

test('an adapter\'s options are listed with their values, saved when changed, and handed to it again after a restart', async () => {
  const directory = temporaryDirectory();
  const driver = new OptionDriver();
  let host = await testHost(directory.path, [driver]);
  try {
    assert.deepEqual(driver.given, [{ fix: true }], '启动时拿到默认值');
    const client = await connect(host.port);
    const listed = await client.call('agents.list');
    assert.deepEqual(listed.agents[0].options, [{ key: 'fix', label: '修复', type: 'boolean', default: true, value: true }]);
    await assert.rejects(client.call('agents.configure', { agent: 'fake', values: { fix: 'yes' } }), /值不对/);
    const changed = await client.call('agents.configure', { agent: 'fake', values: { fix: false } });
    assert.equal(changed.options[0].value, false);
    assert.deepEqual(driver.given.at(-1), { fix: false });
    client.socket.close();
    await host.close();
    host = await testHost(directory.path, [driver]);
    assert.deepEqual(driver.given.at(-1), { fix: false }, '重启后仍是改过的值');
  } finally {
    await host.close();
    directory.remove();
  }
});

test('a conversation starts in its agent\'s default permission, set for each agent, unless it is given one', async () => {
  const directory = temporaryDirectory();
  class Open extends FakeDriver {
    readonly options = [defaultPermissionOption([{ id: 'default', name: '默认', description: null }, { id: 'open', name: '完全放开', description: null }], 'open')];
  }
  const first = new Open('first');
  const host = await testHost(directory.path, [first, new Open('second'), new FakeDriver()], []);
  try {
    const start = async (agent: string, requestId: string, permissionMode?: string) => host.store.conversation((await host.service.send({
      requestId, from: { kind: 'user' }, create: { agent, kind: 'chat', ...(permissionMode ? { permissionMode } : {}) }, text: 'x'
    })).conversationId)!;
    assert.equal((await start('first', 'a')).permissionMode, 'open');
    assert.equal((await start('first', 'b', 'default')).permissionMode, 'default', '指定了就用指定的');
    assert.equal((await start('fake', 'c')).permissionMode, null, '没有这个选项的 Agent 用它自己的默认');
    const client = await connect(host.port);
    await client.call('agents.configure', { agent: 'first', values: { defaultPermissionMode: 'default' } });
    await assert.rejects(client.call('agents.configure', { agent: 'first', values: { defaultPermissionMode: 'nope' } }));
    client.socket.close();
    const changed = await start('first', 'd');
    assert.equal(changed.permissionMode, 'default', '每个 Agent 各设各的');
    assert.equal((await start('second', 'e')).permissionMode, 'open');
    first.latest.end();
    await waitFor(() => host.store.conversation(changed.id)?.status === 'idle');
    await host.service.update(changed.id, { agent: 'second' });
    assert.equal(host.store.conversation(changed.id)!.permissionMode, 'open', '换 Agent 时用新 Agent 的默认');
  } finally {
    await host.close();
    directory.remove();
  }
});
