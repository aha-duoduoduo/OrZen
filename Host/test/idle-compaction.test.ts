import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import { idleCompaction } from '../src/extensions/idle-compaction/index.ts';
import { FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

// A conversation idle until shortly before its agent's prompt cache lapses is compacted, unless
// something came in the meantime, its context is small or a usage window is nearly full
// (docs/compaction.md). The fake agent's cache "lapses" in a fraction of a second.

const AFTER_MS = 150;

let directory: ReturnType<typeof temporaryDirectory>;
let driver: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = new FakeDriver();
  Object.assign(driver.capabilities, { idleCompaction: { afterMs: AFTER_MS } });
  host = await testHost(directory.path, [driver], [idleCompaction()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const send = (text: string, conversationId?: string) => host.service.send({
  requestId: crypto.randomUUID(), from: { kind: 'user' }, text,
  ...(conversationId ? { conversationId } : { create: { agent: 'fake', kind: 'chat' } })
});
const ended = (turnId: string) => waitFor(() => {
  const turn = host.store.turn(turnId);
  return turn && turn.status !== 'running' && turn.status !== 'queued' && turn;
});
/// A turn that leaves this much context.
async function turn(usedTokens: number, conversationId?: string) {
  const sent = await send('做一件事', conversationId);
  driver.latest.emit({ type: 'info', context: { usedTokens, maxTokens: 1_000_000 } });
  driver.latest.end();
  await ended(sent.turnId);
  return sent;
}
const texts = () => driver.sessions.flatMap(session => session.sent.map(input => input.text));

test('an idle conversation with a large context is compacted once, as a turn of its own that says why', async () => {
  const { conversationId } = await turn(300_000);
  await waitFor(() => texts().includes('/compact'));
  const compaction = host.store.conversationTurns(conversationId).at(-1)!;
  assert.equal(compaction.input.text, '/compact');
  assert.deepEqual(compaction.ext['idle-compaction'], { idleMinutes: 0, contextTokens: 300_000 });
  driver.latest.end();
  await ended(compaction.id);
  // What the compaction left starts no wait of its own.
  await sleep(AFTER_MS * 2);
  assert.deepEqual(texts(), ['做一件事', '/compact']);
});

test('a small context, a message in the meantime, or a nearly full usage window is let be', async () => {
  await turn(100_000);

  const { conversationId } = await turn(300_000);
  const next = await send('接着做', conversationId);
  await sleep(AFTER_MS * 2);
  driver.latest.end();
  await ended(next.turnId);

  driver.usageLimits = { checkedAt: new Date().toISOString(), plan: null, windows: [{ id: 'five-hour', label: '5 小时', usedPercent: 95, resetsAt: null, windowMinutes: 300 }] };
  await turn(300_000);
  await sleep(AFTER_MS * 2);
  driver.usageLimits = undefined;
  assert.equal(texts().filter(text => text === '/compact').length, 0);
});

test('turned off, the waits it set go off no more', async () => {
  await turn(300_000);
  await host.extensions.setEnabled('idle-compaction', false);
  await sleep(AFTER_MS * 3);
  assert.deepEqual(texts(), ['做一件事']);
});

test('a compaction that fails is tried once more while the cache lasts', async () => {
  // The cache lasts a ninth of the wait past it, so the failure must come within that: 9 seconds
  // leave one, which a busy machine needs (0.9 left 0.1 and missed it while a build ran).
  Object.assign(driver.capabilities, { idleCompaction: { afterMs: 9_000 } });
  const { conversationId } = await turn(300_000);
  await waitFor(() => texts().includes('/compact'), 30_000);
  const first = host.store.conversationTurns(conversationId).at(-1)!;
  driver.latest.end('failed');
  assert.equal((await ended(first.id)).status, 'failed');
  await waitFor(() => texts().filter(text => text === '/compact').length === 2, 30_000);
  const second = host.store.conversationTurns(conversationId).at(-1)!;
  assert.deepEqual(second.ext['idle-compaction'], { idleMinutes: 0, contextTokens: 300_000, retried: true });
  // A second failure is let be.
  driver.latest.end('failed');
  await ended(second.id);
  await sleep(300);
  assert.equal(texts().filter(text => text === '/compact').length, 2);
});
