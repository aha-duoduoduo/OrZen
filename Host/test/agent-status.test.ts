import assert from 'node:assert/strict';
import test from 'node:test';
import { ProbeCache } from '../src/agents/status.ts';

/// A probe whose answers are queued by the test, on a clock the test moves.
function setup() {
  const clock = { now: 0 };
  const answers: boolean[] = [];
  let probes = 0;
  const cache = new ProbeCache(async () => { probes += 1; return { available: answers.shift() ?? true, probe: probes }; }, value => value.available, () => clock.now);
  return { clock, answers, cache, probes: () => probes };
}

test('a failure after a success keeps the last good answer, retries every 30 s, and shows after 10 minutes', async () => {
  const { clock, answers, cache, probes } = setup();
  answers.push(true, false, false, false);
  assert.equal((await cache.get()).probe, 1);
  clock.now = ProbeCache.freshMs;
  assert.deepEqual(await cache.get(), { available: true, probe: 1 });
  clock.now += ProbeCache.retryMs - 1;
  await cache.get();
  assert.equal(probes(), 2, 'still within the retry wait');
  clock.now += 1;
  assert.deepEqual(await cache.get(), { available: true, probe: 1 });
  assert.equal(probes(), 3);
  clock.now = ProbeCache.freshMs + ProbeCache.giveUpMs;
  assert.deepEqual(await cache.get(), { available: false, probe: 4 });
});

test('a probe that never worked shows its failure at once and retries in 30 s', async () => {
  const { clock, answers, cache } = setup();
  answers.push(false, true);
  assert.equal((await cache.get()).available, false);
  clock.now = ProbeCache.retryMs;
  assert.deepEqual(await cache.get(), { available: true, probe: 2 });
});

test('callers at the same time share one probe', async () => {
  const { cache, probes } = setup();
  await Promise.all([cache.get(), cache.get(), cache.get()]);
  assert.equal(probes(), 1);
});
