import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { Extension, HostApi } from '../src/contracts/extensions.ts';
import { connect, FakeDriver, temporaryDirectory, testHost } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let driver: FakeDriver;
let host: Host;
let api: HostApi;
const calls: { args: Record<string, unknown>; conversationId: string }[] = [];

/// An extension that uses every part of the interface once.
const probe: Extension = {
  name: 'probe',
  setup(host) {
    api = host;
    host.method('echo', params => ({ echoed: params.text }));
    host.tool({
      name: 'remember',
      description: 'Remembers a note for this conversation.',
      inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
      async call(args, context) {
        calls.push({ args, conversationId: context.conversationId });
        host.state.set('note', args.note, context.conversationId);
        return `记下了：${String(args.note)}`;
      }
    });
    host.hooks.sessionOpen(context => ({ instructions: `对话 ${context.conversation.title}` }));
    host.hooks.turnStart(context => (context.newThread ? '之前的上下文' : null));
  }
};

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = new FakeDriver();
  calls.length = 0;
  host = await testHost(directory.path, [driver], [probe]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

test('hooks add MCP and instructions to the session, and context to its first turn', async () => {
  const sent = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'project', cwd: directory.path }, text: '开始' });
  const session = driver.latest;
  assert.equal(session.options.instructions, '对话 开始');
  const [server] = session.options.mcpServers;
  assert.equal(server?.name, 'orzen');
  assert.equal(server?.trusted, true);
  assert.deepEqual(session.sent[0]?.context, ['之前的上下文']);
  session.end();
  await host.service.send({ requestId: 'r2', from: { kind: 'user' }, conversationId: sent.conversationId, text: '第二轮' });
  assert.deepEqual(session.sent[1]?.context, []);
});

test('agents call extension tools through the MCP server, which knows the calling conversation', async () => {
  const sent = await host.service.send({ requestId: 'r1', from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text: '开始' });
  const server = driver.latest.options.mcpServers[0];
  assert.ok(server?.type === 'http');
  const rpc = async (body: unknown) => {
    const response = await fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) });
    if (response.status === 202) return null;
    if (!response.headers.get('content-type')?.startsWith('text/event-stream')) return response.json() as Promise<any>;
    // A tool call is answered as events, the reply last.
    const events = (await response.text()).split('\n').filter(line => line.startsWith('data: '));
    return JSON.parse(events.at(-1)!.slice('data: '.length));
  };
  const initialized = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  assert.equal(await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const listed = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(listed.result.tools.map((tool: { name: string }) => tool.name), ['remember']);
  const called = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'remember', arguments: { note: '买牛奶' } } });
  assert.deepEqual(called.result, { content: [{ type: 'text', text: '记下了：买牛奶' }], isError: false });
  assert.deepEqual(calls, [{ args: { note: '买牛奶' }, conversationId: sent.conversationId }]);
  assert.equal(api.state.get('note', sent.conversationId), '买牛奶');
  const unknown = await fetch(server.url.replace(/[^/]+$/, 'wrong'), { method: 'POST', body: '{}' });
  assert.equal(unknown.status, 404);
});

test('clients call extension methods by name, and extensions send and keep data as themselves', async () => {
  const client = await connect(host.port);
  const hello = await client.call('hello', { client: 'Mac' });
  assert.ok(hello.methods.includes('probe.echo'));
  assert.deepEqual(await client.call('probe.echo', { text: '你好' }), { echoed: '你好' });
  const sent = await api.send({ requestId: 'x1', create: { agent: 'fake', kind: 'chat', role: 'helper' }, text: '扩展发的', meta: { why: '测试' } });
  const conversation = host.store.conversation(sent.conversationId)!;
  assert.deepEqual(conversation.origin, { kind: 'extension', name: 'probe', role: 'helper' });
  const turn = host.store.turn(sent.turnId)!;
  assert.deepEqual(turn.from, { kind: 'extension', name: 'probe' });
  assert.deepEqual(turn.ext, { probe: { why: '测试' } });
  api.setConversationData(sent.conversationId, { pinnedNote: 1 });
  assert.deepEqual(host.store.conversation(sent.conversationId)?.ext, { probe: { pinnedNote: 1 } });
  client.socket.close();
});
