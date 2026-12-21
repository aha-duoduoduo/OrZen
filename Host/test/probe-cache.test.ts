import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProbeCache } from '../src/agents/status.ts';

test('an agent whose program is gone shows so at once; one failing for a while keeps its last good answer', async () => {
  let time = 0;
  let answer = { available: true, gone: false };
  const cache = new ProbeCache(async () => answer, value => value.available, { now: () => time, gone: value => value.gone });
  assert.ok((await cache.get()).available);
  answer = { available: false, gone: false };
  time += ProbeCache.freshMs;
  assert.ok((await cache.get()).available);
  answer = { available: false, gone: true };
  time += ProbeCache.retryMs;
  assert.equal((await cache.get()).available, false);
});
