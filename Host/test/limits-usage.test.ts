import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { UsageLimits } from '../src/contracts/agents.ts';
import { claudeResets, planLimits, withReport } from '../src/agents/claude/limits.ts';
import { withUpdate } from '../src/agents/codex/limits.ts';
import { limits } from '../src/extensions/limits/index.ts';
import { usage } from '../src/extensions/usage/index.ts';
import { connect, FakeDriver, temporaryDirectory, testHost } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let claude: FakeDriver;
let codex: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  claude = new FakeDriver('claude');
  codex = new FakeDriver('codex');
  host = await testHost(directory.path, [claude, codex], [limits(), usage()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

test("Claude's plan reads its windows, Fable's own, extra usage, and the resets that clear Fable's", () => {
  // As Claude Code 2.1.318 and the usage endpoint answered on 2026-11-10, trimmed.
  const plan = planLimits({
    subscription_type: 'max', rate_limits_available: true,
    rate_limits: {
      five_hour: null, seven_day: { utilization: 40, resets_at: '2026-11-11T21:59:59.9+00:00' }, cinder_cove: null,
      model_scoped: [{ display_name: 'Fable', utilization: 12, resets_at: '2026-11-11T22:00:00+00:00' }],
      extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, currency: null },
      spend: { used: { amount_minor: 1234, currency: 'USD', exponent: 2 }, limit: { amount_minor: 5000, currency: 'USD', exponent: 2 }, enabled: true }
    }
  })!;
  assert.deepEqual(plan.windows.map(window => [window.id, window.label, window.usedPercent, window.model ?? null]),
    [['seven_day', '每周', 40, null], ['model:fable', 'Fable 每周', 12, 'Fable']]);
  assert.deepEqual(plan.extraUsage, { used: 12.34, limit: 50, currency: 'USD' });
  const grant = (id: string, fields: object = {}) => ({ id, resets_left: 1, ends_at: '2027-03-09T07:59:00+00:00', clears: ['seven_day_overage_included'], paused: false, usable_now: true, ...fields });
  const resets = claudeResets({
    eligible: true, next_grant_id: 'b',
    grants: [grant('a'), grant('b'), grant('paused', { paused: true }), grant('ended', { ends_at: '2026-01-01T00:00:00+00:00' })]
  }, plan.windows, Date.parse('2026-11-10T00:00:00Z'));
  assert.deepEqual(resets.map(reset => [reset.id, reset.clears, reset.label]), [['b', ['model:fable'], 'Fable 重置'], ['a', ['model:fable'], 'Fable 重置']]);
  assert.deepEqual(claudeResets({ eligible: false, grants: [grant('a')] }, plan.windows), []);
});

// Claude Code's reports were dropped: they were looked for where they come only near a limit.
test("a Claude reply's report updates the windows it tells of, and nothing else; a model's own by the window it is counted in", () => {
  const read: UsageLimits = {
    plan: 'max', checkedAt: '2026-10-19T09:00:00.000Z', extraUsage: { used: 3, limit: 50, currency: 'USD' },
    windows: [
      { id: 'seven_day', label: '每周', usedPercent: 29, resetsAt: '2026-10-21T21:59:59.998Z', windowMinutes: 10_080 },
      { id: 'model:fable', label: 'Fable 每周', usedPercent: 7, resetsAt: '2026-10-21T21:59:59.998Z', windowMinutes: 10_080, model: 'Fable' }
    ],
    resets: [{ id: 'r', label: 'Fable 重置', count: 1, clears: ['model:fable'], expiresAt: null }]
  };
  const recorded = readFileSync(join(import.meta.dirname, 'fixtures', 'claude-turn.jsonl'), 'utf8').split('\n')
    .map(line => line ? JSON.parse(line).record : null).find(record => record?.type === 'rate_limit_event').rate_limit_info;
  const now = new Date('2026-10-19T10:00:00.000Z');
  const { windows, ...rest } = withReport(read, recorded, now)!;
  const { windows: before, ...kept } = read;
  assert.deepEqual(windows, [
    { id: 'five_hour', label: '5 小时', usedPercent: 40, resetsAt: '2026-10-19T11:10:00.000Z', windowMinutes: 300, checkedAt: now.toISOString() },
    { ...before[0], usedPercent: 30, checkedAt: now.toISOString() },
    before[1]
  ]);
  assert.deepEqual(rest, kept, '没带的几项和查询的时间不变');
  assert.equal(withReport({ ...read, windows }, recorded), null, '同样的数字不算新的');
  const rounded = { rateLimitType: 'five_hour', unifiedWindows: { seven_day: { utilization: 0.28, resetsAt: 1792620000 } } };
  assert.equal(withReport(read, rounded, now), null, '同一个窗口里低一个百分点是取整不同，不来回跳');
  const near = withReport(read, { rateLimitType: 'seven_day_overage_included', utilization: 0.923 }, now)!;
  assert.deepEqual(near.windows.map(window => window.usedPercent), [29, 92.3]);
});

test("a Codex reply's update changes its windows and credits, and keeps what it leaves out", () => {
  const read: UsageLimits = {
    account: { id: 'a', label: null }, plan: 'plus', checkedAt: '2026-12-12T17:00:00.000Z', credits: { balance: 33800, unlimited: false },
    windows: [
      { id: 'primary', label: '5小时', usedPercent: 98, resetsAt: '2026-12-12T19:20:27.000Z', windowMinutes: 300 },
      { id: 'secondary', label: '每周', usedPercent: 34, resetsAt: '2026-12-19T04:08:41.000Z', windowMinutes: 10_080 }
    ],
    resets: [{ id: 'r', label: '全量重置', count: 1, clears: ['primary', 'secondary'], expiresAt: null }]
  };
  // As codex 0.177.3 sent it on 2026-12-13.
  const update = {
    limitId: 'codex', limitName: null, normalModelSlug: null,
    primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1797103226 }, secondary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: 1797653320 },
    credits: { hasCredits: true, unlimited: false, balance: '33770.4939075000' }, individualLimit: null, spendControlReached: null, planType: 'plus', rateLimitReachedType: null
  };
  const now = new Date('2026-12-12T17:58:57.000Z');
  const next = withUpdate(read, update, now)!;
  assert.deepEqual(next, {
    ...read, credits: { balance: 33770.4939075, unlimited: false }, windows: [{ ...read.windows[0], usedPercent: 100, checkedAt: now.toISOString() }, read.windows[1]]
  });
  assert.equal(withUpdate(next, { ...update, credits: null }, now), null);
});

const used = (model: string, input: number, output: number, requests: number | null = null) =>
  ({ model, inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: null, costUSD: 0.5, requests });

test('usage outlives a deleted conversation, counts a fork\'s copied turns once, and is read back after a restart', async () => {
  const sent = await host.service.send({ requestId: 'kept', from: { kind: 'user' }, create: { agent: 'claude', kind: 'chat' }, text: 'keep' });
  claude.latest.end('completed', { usage: [used('opus', 70, 30)] });
  const [ran] = host.store.conversationTurns(sent.conversationId);
  await host.service.fork(sent.conversationId, ran!.id);
  let client = await connect(host.port);
  assert.equal((await client.call('usage.summary', { timeZone: 'UTC' })).totals.tokens, 100);
  assert.equal((await client.call('usage.conversations', { timeZone: 'UTC', period: 'all', model: 'opus' })).total, 1);
  await host.service.delete(sent.conversationId);
  assert.equal((await client.call('usage.summary', { timeZone: 'UTC' })).totals.tokens, 100);
  client.socket.close();
  await host.close();
  host = await testHost(directory.path, [claude, codex], [limits(), usage()]);
  client = await connect(host.port);
  assert.equal((await client.call('usage.summary', { timeZone: 'UTC' })).totals.tokens, 100);
  client.socket.close();
});
