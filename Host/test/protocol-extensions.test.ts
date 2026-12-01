import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Extension } from '../src/contracts/extensions.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { checkpoints } from '../src/extensions/checkpoints/index.ts';
import { delegate } from '../src/extensions/delegate/index.ts';
import { files } from '../src/extensions/files/index.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { importer } from '../src/extensions/import/index.ts';
import { library } from '../src/extensions/library/index.ts';
import { limits } from '../src/extensions/limits/index.ts';
import { preferences } from '../src/extensions/preferences/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { titles } from '../src/extensions/titles/index.ts';
import { usage } from '../src/extensions/usage/index.ts';
import { webhooks } from '../src/extensions/webhooks/index.ts';
import { check, stable } from './fixtures.ts';
import { answeredRegistration, connect, FakeDriver, followingPhone, PROGRAMS_MS, temporaryDirectory, testHost, waitFor } from './helpers.ts';

// What apps read from extensions, as shared fixtures: the generic parts (extension list with
// settings, pushes, notifications, items with a display) and the methods the apps' panels call.
// Also the events the Host posts to webhooks, which the push service's tests read. Records carry
// the sequence number of the write that saved them, so nothing may write at a time of its own:
// a webhook's delivery writes its task as it goes, and the badge count it posts by itself after a
// delay comes whenever the machine gets to it, so the webhooks go to a Host of their own.

/// An extension that pushes and notifies when asked, as any extension may.
const probe: Extension = {
  name: 'probe',
  setup(host) {
    host.method('ping', (_params, context) => {
      host.push({ connectionId: context.connectionId! }, 'progress', { done: 1, total: 3 });
      host.notify({ title: '整理完成', body: '日志已压缩', level: 'info' });
      return null;
    });
  }
};

test('what apps read from extensions match the shared fixtures', async () => {
  const directory = temporaryDirectory();
  const claude = new FakeDriver('claude');
  const codex = new FakeDriver('codex');
  codex.usageLimits = {
    plan: 'pro', checkedAt: '2026-01-01T00:00:00.000Z',
    windows: [{ id: 'primary', label: '5小时', usedPercent: 42, resetsAt: '2026-01-01T05:00:00.000Z', windowMinutes: 300 }],
    balances: [{ id: 'newapi', label: 'newapi（pi）', used: 0.25, remaining: null, unit: 'USD', expiresAt: null }]
  };
  const host = await testHost(directory.path, [claude, codex], [
    automation(), checkpoints(), delegate(), files(), handoff(), importer(), library(), limits(), preferences(),
    relay(), titles(), usage(), webhooks({ retryDelaysMs: [], service: 'http://127.0.0.1:9' }), probe
  ]);
  const keep = keeper(directory.path);
  try {
    const owner = await connect(host.port);
    await owner.call('sync', { since: 0 });
    check('extensions.list.result', keep(await owner.call('extensions.list')));

    await owner.call('probe.ping');
    check('push.extension', keep(await waitFor(() => owner.pushed.find(message => message.type === 'extension' && message.event === 'progress'))));
    check('push.notification', keep(await waitFor(() => owner.pushed.find(message => message.type === 'extension' && message.event === 'notification'))));

    // A chat whose turn writes a file, asks for permission, and ends: its snapshot.
    const { id } = await reportTurn(host, owner, claude);
    const snapshot = await waitFor(() => host.store.recentItems(id, 50).find(item => item.kind === 'x.checkpoints.turn'), PROGRAMS_MS);

    // A subagent, leaving an item in the tree of tasks; a role and a task on the project's board.
    await owner.call('delegate.start', { parentId: id, agent: 'claude', prompt: '检查报告里的错别字', title: '检查错别字' });
    await owner.call('relay.setRole', { conversationId: id, role: '写报告', coordinator: true });
    await owner.call('relay.addTask', { cwd: host.store.conversation(id)!.cwd, title: '审一下报告', release: '1.0' });
    check('relay.team.result', keep(await owner.call('relay.team', { cwd: host.store.conversation(id)!.cwd })));
    const watched = await owner.call('conversation.watch', { id });
    for (const kind of ['x.checkpoints.turn', 'x.delegate.task']) {
      check(`item.${kind}`, keep(watched.items.find((item: { kind: string }) => item.kind === kind)));
    }
    check('delegate.tree.result', keep(await owner.call('delegate.tree', { conversationId: id })));
    check('checkpoints.diff.result', keep(await owner.call('checkpoints.diff', { conversationId: id, turnId: snapshot.turnId })));

    check('limits.get.result', keep(await owner.call('limits.get', { agent: 'codex' })));
    check('usage.summary.result', keep(await owner.call('usage.summary', { timeZone: 'Asia/Shanghai' })));
    await owner.call('preferences.set', { values: { defaultAgent: 'claude' } });
    check('preferences.get.result', keep(await owner.call('preferences.get')));
    check('agents.commands.result', keep(await owner.call('agents.commands', { agent: 'claude' })));
    await owner.call('conversation.update', { id, archived: true });
    check('conversation.archived.result', keep(await owner.call('conversation.archived', {})));
    owner.socket.close();
  } finally {
    await host.close();
    directory.remove();
  }
});

test('what the Host posts to webhooks matches the shared fixtures', async () => {
  const directory = temporaryDirectory();
  const posts: string[] = [];
  const receiver = createServer((request, response) => {
    if (answeredRegistration(request, response)) return;
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => { posts.push(body); response.end('ok'); });
  });
  await new Promise<void>(resolve => receiver.listen(0, '127.0.0.1', resolve));
  const address = receiver.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const claude = new FakeDriver('claude');
  const host = await testHost(directory.path, [claude], [checkpoints(), webhooks({ retryDelaysMs: [], service: url })]);
  await followingPhone(host);
  const keep = keeper(directory.path);
  try {
    const owner = await connect(host.port);
    await owner.call('sync', { since: 0 });
    await reportTurn(host, owner, claude);
    await waitFor(() => posts.some(post => post.includes('"request.opened"')) && posts.some(post => post.includes('"turn.ended"')), PROGRAMS_MS);
    check('webhook.request-opened', keep(JSON.parse(posts.find(post => post.includes('"request.opened"'))!)));
    check('webhook.turn-ended', keep(JSON.parse(posts.find(post => post.includes('"turn.ended"'))!)));
    owner.socket.close();
  } finally {
    await host.close();
    receiver.close();
    directory.remove();
  }
});

/// Makes a record the same on every run: ids in the order they appear, times, commits.
function keeper(dataDirectory: string): (value: unknown) => unknown {
  const ids = new Map<string, string>();
  return value => JSON.parse(JSON.stringify(stable(value, dataDirectory, ids))
    .replace(/\b[0-9a-f]{40}\b/g, 'commit')
    .replace(/\b[0-9a-f]{16}\.git\b/g, 'folder.git')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '2026-01-01')
    .replace(/"id":"[0-9a-f]{8}"/g, '"id":"task-1"'));
}

/// A chat whose turn writes a file, asks for permission, is allowed, answers and ends.
async function reportTurn(host: Awaited<ReturnType<typeof testHost>>, owner: Awaited<ReturnType<typeof connect>>, claude: FakeDriver): Promise<{ id: string }> {
  const sent = await owner.call('message.send', { requestId: 'r1', create: { agent: 'claude', kind: 'chat' }, text: '写一份报告' });
  const id = sent.conversationId as string;
  // A new conversation is answered before its agent has started, which waits for the snapshot.
  await waitFor(() => claude.sessions[0]?.sent.length === 1, PROGRAMS_MS);
  await owner.call('conversation.watch', { id });
  const cwd = host.store.conversation(id)!.cwd;
  writeFileSync(join(cwd, 'outputs', 'report.md'), '# 报告\n');
  claude.latest.emit({ type: 'request', nativeId: 'q1', respond: () => undefined, data: { request: 'permission', action: 'file_change', tool: 'Write', input: {}, canAllowForSession: true } });
  const [request] = host.store.pendingRequests(id);
  await owner.call('request.respond', { itemId: request!.id, answer: { decision: 'allow' } });
  claude.latest.emit({ type: 'item', nativeId: 'a1', kind: 'assistant', status: 'completed', data: { text: '报告写好了。' } });
  claude.latest.end('completed', { usage: [{ model: 'small', inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUSD: 0.01, requests: 1 }] });
  return { id };
}
