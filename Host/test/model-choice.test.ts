import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AgentModel } from '../src/contracts/agents.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

/// An agent whose models the user chooses in OrZen, as OpenCode's; its own settings start on `a/one`.
class Choosing extends FakeDriver {
  constructor() {
    super('opencode');
    this.capabilities.modelChoice = true;
    this.models = ['a/one', 'a/two', 'b/three'].map((id): AgentModel => ({ id, name: id, efforts: [] }));
  }
  ownModel() {
    return 'a/one';
  }
}

test('names, order and hiding are OrZen\'s: the agent is given its own ids, and a conversation on a model not offered runs on it still', async () => {
  const directory = temporaryDirectory();
  const driver = new Choosing();
  let host = await testHost(directory.path, [driver]);
  let requests = 0;
  const send = async (target: { conversationId: string } | { model?: string }) => {
    const result = await host.service.send({
      requestId: `r${++requests}`, from: { kind: 'user' }, text: 'x',
      ...('conversationId' in target ? target : { create: { agent: 'opencode', kind: 'chat', ...target } })
    });
    const session = driver.latest;
    session.end();
    await waitFor(() => host.store.conversation(result.conversationId)?.status === 'idle');
    return { id: result.conversationId, opened: session.options.model };
  };
  try {
    const client = await connect(host.port);
    const listed = async () => (await client.call('agents.list')).agents[0];
    const { tag } = await client.call('agents.list', { known: '' });
    assert.deepEqual(await client.call('agents.list', { known: tag }), { tag, unchanged: true }, '没变就不再给整张表');
    const before = await send({});
    const own = await send({ model: 'a/one' });
    assert.equal(before.opened, null, '没设置过时不指定模型');
    assert.equal((await listed()).hiddenModels, undefined);

    await assert.rejects(client.call('agents.setModels', { agent: 'opencode', order: [], shown: [], names: {}, default: null }), /至少/);
    await client.call('agents.setModels', {
      agent: 'opencode', order: ['b/three', 'a/two', 'a/one'], shown: ['b/three', 'a/two'], names: { 'b/three': '三号', 'a/one': '一号' }, default: null
    });
    await waitFor(() => client.pushed.some(message => message.name === 'agents' && message.event === 'changed'));
    const agent = await listed();
    assert.deepEqual((await client.call('agents.list', { known: tag })).agents[0], agent, '改过模型，拿到新的');
    assert.deepEqual(agent.models.map((model: AgentModel) => [model.id, model.name, model.default ?? false]),
      [['b/three', '三号', true], ['a/two', 'a/two', false]], '自己的默认没勾选时用勾选里的第一个');
    assert.deepEqual(agent.hiddenModels.map((model: AgentModel) => [model.id, model.name]), [['a/one', '一号']], '没勾选的仍有名字');

    const fresh = await send({});
    assert.equal(fresh.opened, 'b/three', '发给程序的是它自己的编号');
    assert.equal(host.store.conversation(fresh.id)!.model, 'b/three');

    await client.call('agents.setModels', { agent: 'opencode', order: [], shown: ['a/one', 'a/two'], names: {}, default: 'a/two' });
    const managed = await client.call('agents.models', { agent: 'opencode' });
    assert.equal(managed.chosenDefault, 'a/two', '设过的默认读得回来，弹窗再保存时不丢');
    assert.equal(managed.ownDefault, 'a/one', '页面推算默认用的是 Agent 自己的默认');
    await client.call('agents.setModels', {
      agent: 'opencode', order: ['b/three', 'a/two', 'a/one'], shown: ['b/three', 'a/two'], names: { 'b/three': '三号', 'a/one': '一号' }, default: null
    });

    client.socket.close();
    await host.close();
    host = await testHost(directory.path, [driver]);
    assert.equal((await send({ conversationId: own.id })).opened, 'a/one', '正用着没勾选模型的对话照常打开');
    assert.equal((await send({ conversationId: before.id })).opened, null, '原来没指定模型的对话不被改');
    await host.service.update(before.id, { model: 'a/one' });
    await host.service.update(before.id, { model: null });
    assert.equal(host.store.conversation(before.id)!.model, 'b/three', '改回默认时也用勾选里的默认');
  } finally {
    await host.close();
    directory.remove();
  }
});
