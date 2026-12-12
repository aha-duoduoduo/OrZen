import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check, stable } from './fixtures.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

// The protocol as clients see it, kept in Host/protocol/fixtures: the Host's tests produce these
// messages, and the Swift clients' tests decode the same files. A change to the protocol fails
// here first; regenerate with UPDATE_FIXTURES=1 once the change is intended, then update the
// clients.

test('the messages clients receive match the shared protocol fixtures', async () => {
  const directory = temporaryDirectory();
  const driver = new FakeDriver();
  const host = await testHost(directory.path, [driver]);
  const ids = new Map<string, string>();
  const keep = (value: unknown) => stable(value, directory.path, ids);
  try {
    const client = await connect(host.port);
    check('hello.result', keep(await client.call('hello', { client: 'iPhone' })));
    check('agents.list.result', keep(await client.call('agents.list')));
    await client.call('sync', { since: 0 });
    const sent = await client.call('message.send', { requestId: 'request-1', create: { agent: 'fake', kind: 'chat' }, text: '把日志整理一下' });
    check('message.send.result', keep(sent));
    await waitFor(() => driver.sessions[0]?.sent.length === 1);
    await client.call('conversation.watch', { id: sent.conversationId });

    const session = driver.latest;
    session.emit({ type: 'info', version: '1.0.0', model: 'small' });
    session.emit({ type: 'delta', nativeId: 'r1', kind: 'reasoning', text: '先看日志目录' });
    session.emit({ type: 'item', nativeId: 'r1', kind: 'reasoning', status: 'completed', data: { text: '先看日志目录' } });
    session.emit({ type: 'item', nativeId: 'p1', kind: 'plan', status: 'completed', data: { text: '1. 找到日志\n2. 压缩旧日志' } });
    session.emit({ type: 'item', nativeId: 't1', kind: 'todo', status: 'completed', data: { tool: 'TodoWrite', input: {}, entries: [{ text: '压缩旧日志', status: 'in_progress' }] } });
    session.emit({ type: 'item', nativeId: 's1', kind: 'search', status: 'completed', data: { tool: 'Glob', input: { pattern: '*.log' }, pattern: '*.log', output: 'app.log' } });
    session.emit({ type: 'item', nativeId: 'c1', kind: 'command', status: 'completed', data: { tool: 'Bash', input: { command: 'cat app.log' }, command: 'cat app.log', output: 'x'.repeat(20_000), exitCode: 0 } });
    session.emit({
      type: 'request', nativeId: 'q1', respond: () => undefined,
      data: { request: 'permission', action: 'file_change', tool: 'Write', input: { file_path: 'app.log.gz' }, title: '写入 app.log.gz', canAllowForSession: true }
    });
    const [request] = host.store.pendingRequests(sent.conversationId);
    await client.call('request.respond', { itemId: request!.id, answer: { decision: 'allow' } });
    session.emit({ type: 'item', nativeId: 'f1', kind: 'file_change', status: 'completed', data: { tool: 'Write', input: {}, changes: [{ path: 'app.log.gz', kind: 'write' }] } });
    session.emit({ type: 'item', nativeId: 'w1', kind: 'web', status: 'completed', data: { tool: 'WebSearch', input: {}, query: 'logrotate', output: '…' } });
    session.emit({ type: 'item', nativeId: 'a1', kind: 'subagent', status: 'completed', data: { tool: 'Task', input: {}, description: '检查磁盘', output: '剩余 40%' } });
    session.emit({ type: 'item', nativeId: 'a1-answer', parentNativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '剩余 40%' } });
    session.emit({ type: 'item', nativeId: 'm1', kind: 'tool', status: 'completed', data: { tool: 'mcp__docs__lookup', server: 'docs', name: 'lookup', input: {}, output: '无' } });
    session.emit({ type: 'item', nativeId: 'k1', kind: 'compaction', status: 'completed', data: { trigger: 'auto' } });
    session.emit({ type: 'delta', nativeId: 'final', kind: 'assistant', text: '整理好了。' });
    session.emit({ type: 'item', nativeId: 'final', kind: 'assistant', status: 'completed', data: { text: '整理好了。', phase: 'final' } });
    session.emit({ type: 'info', context: { usedTokens: 1200, maxTokens: 200000 } });
    session.end('failed', {
      failure: { class: 'usage_limit', message: '额度用完', code: 'rate_limit', resetAt: '2026-01-01T05:00:00.000Z' },
      usage: [{ model: 'small', inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 0, reasoningTokens: 2, costUSD: 0.01, requests: 3 }],
      nativeTurnId: 'native-turn'
    });
    await waitFor(() => client.pushed.some(message => message.type === 'changes' && message.turns.some((turn: { status: string }) => turn.status === 'failed')));

    const pushes = client.pushed.filter(message => message.type === 'changes');
    check('push.changes', keep(pushes.at(-1)));
    check('push.delta', keep(client.pushed.find(message => message.type === 'delta')));
    const window = await client.call('conversation.watch', { id: sent.conversationId });
    check('conversation.watch.result', keep(window));
    const truncated = window.items.find((item: { kind: string }) => item.kind === 'command');
    assert.deepEqual(truncated.truncated, ['output']);
    check('item.get.result', keep(await client.call('item.get', { id: truncated.id })));
    const error = await client.call('conversation.open', { id: 'missing' })
      .catch((cause: Error & { code?: string }) => ({ error: { code: cause.code, message: cause.message } }));
    check('error', error);
    client.socket.close();
  } finally {
    await host.close();
    directory.remove();
  }
});
