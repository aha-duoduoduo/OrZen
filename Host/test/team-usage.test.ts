import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { UsageLimits } from '../src/contracts/agents.ts';
import type { ModelUsage } from '../src/contracts/records.ts';
import { limits } from '../src/extensions/limits/index.ts';
import { usage } from '../src/extensions/usage/index.ts';
import { callTool, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let claude: FakeDriver;
let codex: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  claude = new FakeDriver('claude-code');
  codex = new FakeDriver('codex');
  host = await testHost(directory.path, [claude, codex], [limits(), usage()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const start = (agent: string, text: string) => host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent, kind: 'project', cwd: directory.path }, text });
const weekly = (usedPercent: number, extra: Partial<UsageLimits> = {}): UsageLimits => ({
  plan: 'max', checkedAt: new Date().toISOString(), ...extra,
  windows: [{ id: 'seven_day', label: '每周', usedPercent, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), windowMinutes: 10_080 }]
});
const tokens = (model: string, outputTokens: number, costUSD: number | null = null): ModelUsage =>
  ({ model, inputTokens: 0, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: null, costUSD, requests: 3 });

// A wrong share would have the coordinator move work for nothing, and looks like any other figure.
test('team_usage gives shares of the week once enough of it is used, the running turn by the prices, and asks no account', async () => {
  const one = await start('claude-code', '甲');
  claude.latest.end('completed', { usage: [tokens('claude-opus-5-5', 1_000_000, 30)] });
  await waitFor(() => host.store.turn(one.turnId)?.status === 'completed');
  const two = await start('claude-code', '乙');
  const session = claude.latest;
  const line = async (title: string) => {
    const lines = (await callTool(session, 'team_usage')).text.split('\n');
    return lines[lines.findIndex(entry => entry.startsWith(`「${title}」`)) + 1]!;
  };
  // Too little of the week used to tell by.
  claude.replied(weekly(3));
  assert.match(await line('甲'), /^今天 30 美元/);
  assert.match(await line('乙'), /^今天 没有用量，不含正在运行的这一轮/);
  // 500,000 tokens of output at 20 dollars a million so far: 40 dollars are 20%.
  session.emit({ type: 'info', usage: [tokens('claude-opus-5-5', 500_000)] });
  claude.replied(weekly(20));
  assert.match(await line('甲'), /^今天 15%（读缓存 0%、写缓存 0%、输出 100%，3 次调用），七天 15%/);
  assert.match(await line('乙'), /^今天 5\.0%（/);
  // Ended, the turn counts once, with what it cost.
  session.end('completed', { usage: [tokens('claude-opus-5-5', 500_000, 10)] });
  await waitFor(() => host.store.turn(two.turnId)?.status === 'completed');
  claude.replied(weekly(40));
  assert.match(await line('甲'), /^今天 30%/);
  // A reset emptied the week: what a percent stood for holds until enough is used again.
  claude.replied(weekly(0));
  assert.match(await line('甲'), /^今天 30%/);
  assert.equal(claude.limitsRead + codex.limitsRead, 0);
});

test('an account another machine runs gives no share, as the rest of it was used there', async () => {
  const sent = await start('claude-code', '甲');
  claude.latest.end('completed', { usage: [tokens('claude-opus-5-5', 1_000_000, 30)] });
  await waitFor(() => host.store.turn(sent.turnId)?.status === 'completed');
  claude.replied(weekly(20, { elsewhere: true }));
  assert.match((await callTool(claude.latest, 'team_usage')).text, /今天 30 美元/);
});
