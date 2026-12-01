import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { AgentStatus } from '../src/contracts/agents.ts';
import { aside } from '../src/extensions/aside/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost } from './helpers.ts';

/// An agent with a mode in which it only reads, as Claude Code's plan mode.
class ReadingDriver extends FakeDriver {
  override async status(): Promise<AgentStatus> {
    const status = await super.status();
    return { ...status, permissionModes: [...status.permissionModes, { id: 'plan', name: '计划', description: null, changes: 'never' }] };
  }
}

let directory: ReturnType<typeof temporaryDirectory>;
let driver: ReadingDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = new ReadingDriver();
  host = await testHost(directory.path, [driver], [aside()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

test('a side question forks the conversation into a read-only child, or starts one empty without its context', async () => {
  const sent = await host.service.send({
    requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: directory.path }, text: '记住 ALPHA'
  });
  driver.latest.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '记住了' } });
  driver.latest.end();
  const source = sent.conversationId;
  const native = driver.latest.nativeId;
  const client = await connect(host.port);
  try {
    const asked = await client.call('aside.ask', { conversationId: source, text: '我让你记住了什么？' });
    const side = host.store.conversation(asked.conversationId)!;
    assert.equal(side.parentId, source, '是原对话的子对话，列表里不显示');
    assert.deepEqual(side.origin, { kind: 'extension', name: 'aside', role: 'aside' });
    assert.equal(side.permissionMode, 'plan', 'Agent 只读');
    assert.deepEqual(side.forkedFrom, { conversationId: source, turnId: sent.turnId });
    assert.deepEqual(host.store.conversationTurns(side.id).map(turn => turn.input.text), ['记住 ALPHA', '我让你记住了什么？']);
    assert.deepEqual(driver.branches, [{ from: native, keep: 1 }]);
    assert.equal(driver.latest.options.nativeId, `${native}~1`, '在分支出的原生会话上回答');
    driver.latest.end();

    const empty = await client.call('aside.ask', { conversationId: source, text: '另一个问题', context: false });
    const fresh = host.store.conversation(empty.conversationId)!;
    assert.equal(fresh.parentId, source);
    assert.equal(fresh.forkedFrom, null);
    assert.equal(fresh.cwd, directory.path);
    assert.equal(fresh.permissionMode, 'plan');
    assert.deepEqual(host.store.conversationTurns(fresh.id).map(turn => turn.input.text), ['另一个问题']);
    driver.latest.end();

    assert.equal(host.store.conversationTurns(source).length, 1, '原对话不变');
    await assert.rejects(client.call('aside.ask', { conversationId: source, text: '  ' }), /没有问题/);
  } finally {
    client.socket.close();
  }
});
