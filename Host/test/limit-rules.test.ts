import assert from 'node:assert/strict';
import { test } from 'node:test';
import { limits } from '../src/extensions/limits/index.ts';
import type { HostApi } from '../src/contracts/extensions.ts';
import { FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

// A reset or credits spent for a turn cannot be had back: one spent on another agent's account
// than the turn ran on is lost.
test('a limit rule spends no reset of the agent chosen while another agent\'s turn ran into its limit', { timeout: 15_000 }, async () => {
  const directory = temporaryDirectory();
  const codex = new FakeDriver('codex');
  const claude = new FakeDriver('claude-code');
  claude.usageLimits = {
    account: { id: 'a', label: 'a' }, plan: null, checkedAt: new Date().toISOString(),
    windows: [{ id: 'five', label: '5 小时', usedPercent: 100, resetsAt: null, windowMinutes: 300 }],
    resets: [{ id: 'r1', label: '重置', count: 1, clears: ['five'], expiresAt: null }]
  };
  let rules: HostApi | null = null;
  const ruling = limits();
  const setup = ruling.setup.bind(ruling);
  ruling.setup = host => { rules = host; return setup(host); };
  const host = await testHost(directory.path, [codex, claude], [ruling]);
  try {
    const sent = await host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'codex', kind: 'chat' }, text: '第一条' });
    await waitFor(() => codex.sessions.length === 1);
    rules!.setConversationData(sent.conversationId, { rule: {
      steps: [{ do: 'reset' }], primary: { agent: 'codex', model: null, effort: null }, until: null, sincePosition: 0, setAt: new Date().toISOString()
    } });
    await host.service.update(sent.conversationId, { agent: 'claude-code' });
    codex.latest.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: null } });
    await waitFor(() => host.store.turn(sent.turnId)?.status === 'failed');
    await waitFor(() => claude.resetsUsed.length || host.store.recentItems(sent.conversationId, 20).some(item => JSON.stringify(item.data).includes('都用不上')), 8_000);
    assert.deepEqual(claude.resetsUsed, []);
  } finally {
    await host.close();
    directory.remove();
  }
});
