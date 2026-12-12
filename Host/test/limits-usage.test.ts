import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { UsageLimits } from '../src/contracts/agents.ts';
import type { Turn } from '../src/contracts/records.ts';
import { ClaudeAccount, claudeResets, planLimits, withReport } from '../src/agents/claude/limits.ts';
import { codexResets, credits, withUpdate } from '../src/agents/codex/limits.ts';
import { limits } from '../src/extensions/limits/index.ts';
import { listedName, summarize, usage } from '../src/extensions/usage/index.ts';
import { Ledger } from '../src/extensions/usage/ledger.ts';
import type { Conversation } from '../src/contracts/records.ts';
import { connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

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

test('limits come from the agents that can read them', async () => {
  codex.usageLimits = {
    plan: 'pro', checkedAt: '2026-10-19T00:00:00.000Z',
    windows: [{ id: 'primary', label: '5小时', usedPercent: 42, resetsAt: '2026-10-19T05:00:00.000Z', windowMinutes: 300 }]
  };
  const client = await connect(host.port);
  const { agents } = await client.call('limits.get');
  assert.deepEqual(agents.map((entry: { agent: string; limits: { plan: string } }) => [entry.agent, entry.limits.plan]), [['codex', 'pro']]);
  // A read that fails keeps the last answer.
  codex.limitsFailure = new Error('超时');
  const again = await client.call('limits.get', { refresh: true });
  assert.deepEqual(again.agents.map((entry: { agent: string; limits: { plan: string } }) => [entry.agent, entry.limits.plan]), [['codex', 'pro']]);
  codex.limitsFailure = undefined;
  client.socket.close();
});

test('a reset empties its windows and answers with the limits read again', async () => {
  codex.usageLimits = {
    plan: 'plus', checkedAt: '2026-11-10T00:00:00.000Z',
    windows: [{ id: 'primary', label: '5小时', usedPercent: 100, resetsAt: '2026-11-10T05:00:00.000Z', windowMinutes: 300 }],
    resets: [{ id: 'r1', label: '全量重置', count: 1, clears: ['primary'], expiresAt: null }]
  };
  const client = await connect(host.port);
  await client.call('limits.get');
  const done = await client.call('limits.reset', { agent: 'codex', reset: 'r1' });
  assert.equal(done.outcome, 'reset');
  // Not the answer cached a moment ago.
  assert.equal(done.limits.windows[0].usedPercent, 0);
  assert.deepEqual(done.limits.resets, []);
  assert.deepEqual(codex.resetsUsed, ['r1']);
  client.socket.close();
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

test("Claude's resets are asked for once a day and again after one is used, kept on disk, named by what they clear", async () => {
  const grant = (id: string, left: number, clears: string[]) => ({ id, resets_left: left, ends_at: '2099-01-01T00:00:00+00:00', clears, paused: false, usable_now: true });
  const answer = (full: number) => Response.json({ cedar_ember: { eligible: true, next_grant_id: 'full', grants: [
    grant('full', full, ['seven_day', 'seven_day_overage_included']), grant('fable', 1, ['seven_day_overage_included'])
  ] } });
  const answers: Response[] = [answer(1), new Response('{}', { status: 429, headers: { 'retry-after': '120' } }), Response.json({ result: 'reset' }), answer(0)];
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: URL) => { asked.push(url.pathname); return answers.shift()!; }) as typeof fetch;
  try {
    const options = { environment: async () => ({ CLAUDE_CONFIG_DIR: directory.path }), version: async () => '2.1.318', dataDirectory: directory.path, token: async () => 't', log: () => {} };
    const windows = [
      { id: 'seven_day', label: '每周', usedPercent: 51, resetsAt: null, windowMinutes: 10_080 },
      { id: 'model:fable', label: 'Fable 每周', usedPercent: 0, resetsAt: null, windowMinutes: 10_080, model: 'Fable' }
    ];
    const account = new ClaudeAccount(options);
    // Nothing kept yet: asked at once.
    assert.deepEqual((await account.resets(windows)).resets.map(reset => [reset.id, reset.label, reset.count]), [['full', '全量重置', 1], ['fable', 'Fable 重置', 1]]);
    // Asked today: kept.
    await account.resets(windows);
    await assert.rejects(account.query(), /2 分钟后再试/);
    // Another Host process reads what was kept.
    const again = new ClaudeAccount(options);
    assert.equal((await again.resets(windows)).resets.length, 2);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(directory.path, '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: 'o' } }));
    assert.equal(await again.claim('full'), 'reset');
    // Used, asked again.
    assert.deepEqual((await again.resets(windows)).resets.map(reset => reset.id), ['fable']);
    assert.deepEqual(asked, ['/api/oauth/usage', '/api/oauth/usage', '/api/organizations/o/reset_rate_limits', '/api/oauth/usage']);
  } finally {
    globalThis.fetch = realFetch;
  }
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
  // As Claude Code sent it (recorded).
  const recorded = readFileSync(join(import.meta.dirname, 'fixtures', 'claude-turn.jsonl'), 'utf8').split('\n')
    .map(line => line ? JSON.parse(line).record : null).find(record => record?.type === 'rate_limit_event').rate_limit_info;
  const now = new Date('2026-10-19T10:00:00.000Z');
  const { windows, ...rest } = withReport(read, recorded, now)!;
  const { windows: before, ...kept } = read;
  assert.deepEqual(windows, [
    // Not in use when the limits were read.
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

test("what a reply tells reaches the apps at once and does not put off the next read", async () => {
  const limits = (usedPercent: number): UsageLimits => ({
    plan: 'plus', checkedAt: new Date().toISOString(), windows: [{ id: 'primary', label: '5小时', usedPercent, resetsAt: null, windowMinutes: 300 }]
  });
  codex.usageLimits = limits(20);
  const client = await connect(host.port);
  codex.replied(limits(10));
  await waitFor(() => client.pushed.some(message => message.name === 'limits' && message.event === 'changed' && message.data.limits.windows[0].usedPercent === 10));
  assert.equal(codex.limitsRead, 0);
  assert.equal((await client.call('limits.get', { agent: 'codex' })).agents[0].limits.windows[0].usedPercent, 20, '回复带回的不算查过');
  codex.replied(limits(30));
  assert.equal((await client.call('limits.get', { agent: 'codex' })).agents[0].limits.windows[0].usedPercent, 30, '刚查过，给更新的那个');
  assert.equal(codex.limitsRead, 1);
  client.socket.close();
});

test("Codex's credits, and its reset credits soonest to expire first, the unlisted as one it picks", () => {
  assert.deepEqual(credits({ hasCredits: true, unlimited: false, balance: '37937.3382650000' }), { balance: 37937.338265, unlimited: false });
  assert.equal(credits({ hasCredits: false, unlimited: false, balance: '0' }), null);
  const windows = [
    { id: 'primary', label: '5小时', usedPercent: 0, resetsAt: null, windowMinutes: 300 },
    { id: 'secondary', label: '每周', usedPercent: 39, resetsAt: null, windowMinutes: 10_080 }
  ];
  const resets = codexResets({
    availableCount: 3,
    credits: [
      { id: 'late', status: 'available', expiresAt: 1796161340 },
      { id: 'soon', status: 'available', expiresAt: 1796065086 },
      { id: 'used', status: 'redeemed', expiresAt: 1796065086 }
    ]
  }, windows);
  assert.deepEqual(resets.map(reset => [reset.id, reset.count]), [['soon', 1], ['late', 1], ['next', 1]]);
  assert.deepEqual(resets[0]!.clears, ['primary', 'secondary']);
  assert.equal(resets[0]!.label, '全量重置');
});

const turn = (fields: Partial<Turn>): Turn => ({
  id: crypto.randomUUID(), conversationId: 'c', threadId: null, position: 0, status: 'completed', reverted: null, copiedFrom: null, input: { text: '', attachments: [] },
  from: { kind: 'user', client: 'iPhone' }, agent: 'claude', agentVersion: null, model: null, effort: null, permissionMode: null,
  hostVersion: null, nativeTurnId: null, userItemId: null, failure: null, stoppedBy: null, usage: null, context: null, durationMs: null,
  createdAt: '', startedAt: null, firstOutputAt: null, completedAt: null, ext: {}, seq: 0, ...fields
});
const used = (model: string, input: number, output: number, requests: number | null = null) =>
  ({ model, inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: null, costUSD: 0.5, requests });
/// The ledger's entries for turns that ended.
const entries = (turns: Turn[]) => {
  const saved = new Map<string, unknown>();
  const ledger = new Ledger({ get: <T>(key: string) => (saved.get(key) ?? null) as T | null, set: (key: string, value: unknown) => { saved.set(key, value); } });
  for (const turn of turns) ledger.add(turn);
  return [...ledger.entries()];
};

test('usage adds up by day, model, agent and device, with the peak day and the current streak', async () => {
  const turns = [
    turn({ completedAt: '2026-10-17T10:00:00.000Z', usage: [used('opus', 100, 50)] }),
    turn({ completedAt: '2026-10-18T10:00:00.000Z', usage: [used('opus', 1000, 500), used('haiku', 10, 5)] }),
    turn({ completedAt: '2026-10-19T09:00:00.000Z', agent: 'codex', from: { kind: 'user', client: 'Mac' }, usage: [used('gpt-6', 200, 100, 3)] }),
    turn({ completedAt: '2026-10-19T09:30:00.000Z', usage: null })
  ];
  const summary = summarize(entries(turns), 'Asia/Shanghai', new Date('2026-10-19T12:00:00.000Z'));
  assert.equal(summary.totals.tokens, 1965);
  assert.equal(summary.totals.requests, 3);
  assert.equal(summary.totals.turns, 3);
  assert.deepEqual(summary.peakDay, { date: '2026-10-18', tokens: 1515 });
  assert.equal(summary.streak, 3);
  assert.deepEqual(summary.models.map(model => [model.model, model.tokens]), [['opus', 1650], ['gpt-6', 300], ['haiku', 15]]);
  assert.deepEqual(summary.clients.map(client => client.client), ['iPhone', 'Mac']);

  await host.service.send({ requestId: 'r1', from: { kind: 'user', client: 'iPad' }, create: { agent: 'claude', kind: 'chat' }, text: '算一下' });
  claude.latest.end('completed', { usage: [used('opus', 7, 3)] });
  const client = await connect(host.port);
  const live = await client.call('usage.summary', { timeZone: 'Asia/Shanghai' });
  assert.equal(live.totals.tokens, 10);
  assert.deepEqual(live.clients.map((entry: { client: string }) => entry.client), ['iPad']);
  client.socket.close();
});

test('the ledger keeps the name a model had, and counts a renamed model under its new id', () => {
  const saved = new Map<string, unknown>();
  const state = { get: <T>(key: string) => (saved.get(key) ?? null) as T | null, set: (key: string, value: unknown) => { saved.set(key, value); } };
  const ledger = new Ledger(state);
  const names = (agent: string, model: string) => agent === 'pi' && model === 'gate/fast' ? 'Fast' : null;
  ledger.add(turn({ agent: 'pi', completedAt: '2026-10-18T10:00:00.000Z', usage: [used('old/v4', 100, 0)] }), names);
  ledger.add(turn({ agent: 'codex', completedAt: '2026-10-18T10:30:00.000Z', usage: [used('old/v4-1M', 10, 0)] }), names);
  ledger.add(turn({ agent: 'pi', completedAt: '2026-10-18T10:40:00.000Z', usage: [used('gate/fast', 1, 0)] }), names);
  ledger.add(turn({ agent: 'claude', completedAt: '2026-10-18T10:50:00.000Z', usage: [used('old/v4', 5, 0)] }), names);
  const now = new Date('2026-10-19T12:00:00.000Z');
  assert.deepEqual(summarize(ledger.entries(), 'UTC', now).models.map(model => [model.model, model.name ?? null]),
    [['old/v4', null], ['old/v4-1M', null], ['gate/fast', 'Fast']]);

  assert.equal(ledger.rename('pi', { 'old/v4': 'gate/fast' }), 1);
  assert.equal(ledger.rename('codex', { 'old/v4-1M': 'gate/fast' }), 1);
  // What another agent counted under the same id stays its own, and the counts survive a restart.
  const models = summarize(new Ledger(state).entries(), 'UTC', now).models;
  assert.deepEqual(models.map(model => [model.model, model.tokens, model.agents.sort(), model.name ?? null]),
    [['gate/fast', 111, ['codex', 'pi'], 'Fast'], ['old/v4', 5, ['claude'], null]]);
  assert.equal(models[0]!.turns, 3);
});

test('a model is named from its agent\'s list, by id or by the name that ends a resolved id', () => {
  const models = [
    { id: 'default', name: 'Default (recommended)', efforts: [] },
    { id: 'haiku', name: 'Haiku 5.5', efforts: [] },
    { id: 'XAPI/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', efforts: [] }
  ];
  assert.equal(listedName(models, 'XAPI/deepseek-v4.1-flash'), 'DeepSeek V4.1 Flash');
  assert.equal(listedName(models, 'claude-haiku-5-5'), 'Haiku 5.5');
  assert.equal(listedName(models, 'default'), null);
  assert.equal(listedName(models, 'newapi/deepseek-v4-flash'), null);
});

test('renaming a model moves its turns and its usage to the new id, and new turns keep the model\'s name', async () => {
  codex.models = [{ id: 'gate/fast', name: 'Fast', efforts: [] }];
  const client = await connect(host.port);
  await host.service.send({ requestId: 'r1', from: { kind: 'user', client: 'Mac' }, create: { agent: 'codex', kind: 'chat', model: 'old/v4' }, text: '算一下' });
  codex.latest.end('completed', { usage: [used('old/v4', 7, 3)] });
  await host.service.send({ requestId: 'r2', from: { kind: 'user', client: 'Mac' }, create: { agent: 'codex', kind: 'chat', model: 'gate/fast' }, text: '再算' });
  codex.latest.end('completed', { usage: [used('gate/fast', 1, 1)] });

  const renamed = await client.call('usage.renameModels', { agent: 'codex', names: { 'old/v4': 'gate/fast' } });
  assert.deepEqual(renamed, { conversations: 1, turns: 1, tallies: 1 });
  const summary = await client.call('usage.summary', { timeZone: 'UTC' });
  assert.deepEqual(summary.models.map((model: { model: string; name?: string; tokens: number }) => [model.model, model.name, model.tokens]), [['gate/fast', 'Fast', 12]]);
  const detail = await client.call('usage.conversations', { timeZone: 'UTC', model: 'gate/fast' });
  assert.equal(detail.total, 2);
  client.socket.close();
});

test('usage periods follow local calendar boundaries and isolate cached summary requests', async () => {
  const now = new Date('2026-10-24T00:30:00.000Z');
  const turns = [
    turn({ completedAt: '2026-10-17T15:59:59.000Z', usage: [used('old', 10, 0)] }),
    turn({ completedAt: '2026-10-17T16:00:00.000Z', usage: [used('week-start', 20, 0)] }),
    turn({ completedAt: '2026-10-23T15:59:59.000Z', usage: [used('yesterday', 30, 0)] }),
    turn({ completedAt: '2026-10-23T16:00:00.000Z', usage: [used('today', 40, 0)] })
  ];
  const today = summarize(entries(turns), 'Asia/Shanghai', now, 'today');
  const week = summarize(entries(turns), 'Asia/Shanghai', now, 'week');
  const all = summarize(entries(turns), 'Asia/Shanghai', now);
  assert.deepEqual(today.range, { period: 'today', from: '2026-10-24', to: '2026-10-24' });
  assert.equal(today.totals.tokens, 40);
  assert.deepEqual(week.range, { period: 'week', from: '2026-10-18', to: '2026-10-24' });
  assert.equal(week.totals.tokens, 90);
  assert.equal(week.activeDays, 3);
  assert.equal(all.totals.tokens, 100);
  assert.equal(all.range.from, '2026-10-17');
  assert.deepEqual(summarize([], 'UTC', now, 'all').range, { period: 'all', from: null, to: '2026-10-24' });

  // Each period is cached apart: a lifetime summary does not answer for today.
  const client = await connect(host.port);
  assert.equal((await client.call('usage.summary', { timeZone: 'UTC', period: 'today' })).totals.tokens, 0);
  await host.service.send({ requestId: 'range-1', from: { kind: 'user' }, create: { agent: 'claude', kind: 'chat' }, text: 'range' });
  claude.latest.end('completed', { usage: [used('opus', 7, 3)] });
  for (const period of ['all', 'week', 'today']) assert.equal((await client.call('usage.summary', { timeZone: 'UTC', period })).totals.tokens, 10);
  client.socket.close();
});

test('seven calendar days remain seven across daylight-saving transitions', () => {
  const now = new Date('2026-11-02T05:30:00.000Z'); // 00:30 after the fall-back transition.
  const source = [
    turn({ completedAt: '2026-10-27T03:59:59.000Z', usage: [used('before', 10, 0)] }),
    turn({ completedAt: '2026-10-27T04:00:00.000Z', usage: [used('inside', 20, 0)] })
  ];
  const summary = summarize(entries(source), 'America/New_York', now, 'week');
  assert.deepEqual(summary.range, { period: 'week', from: '2026-10-27', to: '2026-11-02' });
  assert.equal(summary.totals.tokens, 20);
});

test('model details list recorded conversations most first, count a turn once, isolate models and periods, and day links follow turn dates', async () => {
  const first = await host.service.send({ requestId: 'detail-a', from: { kind: 'user' }, create: { agent: 'claude', kind: 'chat' }, text: 'first' });
  claude.latest.end('completed', { usage: [used('opus', 10, 0)] });
  await host.service.send({ requestId: 'detail-a2', from: { kind: 'user' }, conversationId: first.conversationId, text: 'again' });
  claude.latest.end('completed', { usage: [used('opus', 4, 0), used('opus', 3, 0), used('haiku', 4, 0)] });
  const second = await host.service.send({ requestId: 'detail-b', from: { kind: 'user' }, create: { agent: 'claude', kind: 'chat' }, text: 'yesterday' });
  claude.latest.end('completed', { usage: [used('opus', 20, 0)] });
  const yesterday = new Date(Date.now() - 86_400_000).toISOString();
  const recorded = host.store.conversationTurns(second.conversationId)[0]!;
  host.store.write(tx => tx.putTurn({ ...recorded, completedAt: yesterday }));
  await host.service.send({ requestId: 'detail-c', from: { kind: 'user' }, create: { agent: 'claude', kind: 'chat' }, text: 'other model' });
  claude.latest.end('completed', { usage: [used('haiku', 99, 0)] });
  const client = await connect(host.port);
  const one = await client.call('usage.conversations', { timeZone: 'UTC', period: 'all', model: 'opus', limit: 1 });
  assert.equal(one.total, 2);
  assert.deepEqual(one.rows.map((row: { conversationId: string; tokens: number }) => [row.conversationId, row.tokens]), [[second.conversationId, 20]]);
  const all = await client.call('usage.conversations', { timeZone: 'UTC', period: 'all', model: 'opus' });
  assert.equal(all.rows[1].conversationId, first.conversationId);
  assert.equal(all.rows[1].tokens, 17);
  assert.equal(all.rows[1].turns, 2);
  const today = await client.call('usage.conversations', { timeZone: 'UTC', period: 'today', model: 'opus' });
  assert.deepEqual(today.rows.map((row: { conversationId: string }) => row.conversationId), [first.conversationId]);
  const selectedDay = await client.call('usage.day', { timeZone: 'UTC', date: yesterday.slice(0, 10) });
  assert.deepEqual(selectedDay.conversations.map((row: Conversation) => row.id), [second.conversationId]);
  assert.equal((await client.call('usage.day', { timeZone: 'UTC', date: '2020-01-01' })).conversations.length, 0);
  assert.equal((await client.call('usage.conversations', { timeZone: 'UTC', period: 'all', model: 'missing' })).total, 0);
  client.socket.close();
});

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

test('the run of active days counts calendar dates, over a day of 23 hours too', () => {
  // In New York 2026-03-08 has 23 hours; half past midnight the next day, 24 hours back is the 7th.
  const zone = 'America/New_York';
  const now = new Date('2026-03-09T04:30:00.000Z');
  const used = (hour: string) => ({
    hour, source: 'orzen' as const, agent: 'claude', model: 'opus', client: 'Mac',
    tokens: 2, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUSD: 0, requests: 1, turns: 1
  });
  // Noon in New York on the 7th, 8th and 9th.
  const summary = summarize([used('2026-03-07T17'), used('2026-03-08T16'), used('2026-03-09T04')], zone, now);
  assert.equal(summary.streak, 3);
});
