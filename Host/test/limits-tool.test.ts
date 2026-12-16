import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { UsageLimits } from '../src/contracts/agents.ts';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseUsage } from '../src/agents/acp/antigravity-quota.ts';
import { openCodeKey, parseOpenCodeUsage } from '../src/agents/acp/opencode-usage.ts';
import { limits } from '../src/extensions/limits/index.ts';
import { callTool, connect, FakeDriver, temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let driver: FakeDriver;
let other: FakeDriver;
let host: Host;
/// How far the limits' clock is ahead.
let clock = 0;

const account = (usedPercent: number): UsageLimits => ({
  plan: 'plus', checkedAt: new Date().toISOString(),
  windows: [{ id: 'primary', label: '5小时', usedPercent, resetsAt: null, windowMinutes: 300 }],
  resets: [{ id: 'r1', label: '全量重置', count: 1, clears: ['primary'], expiresAt: null }]
});

beforeEach(async () => {
  directory = temporaryDirectory();
  driver = new FakeDriver();
  other = new FakeDriver('other');
  clock = 0;
  host = await testHost(directory.path, [driver, other], [limits({ now: () => Date.now() + clock })]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const startChat = (text = '跑一个长任务') => host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat' }, text });
const ruleLines = (conversationId: string) => host.store.recentItems(conversationId, 50).filter(item => item.kind === 'x.limits.rule')
  .sort((a, b) => a.position - b.position).map(item => { const display = item.data.display as { title: string; text: string }; return `${display.title}：${display.text}`; });

test('the tool reads live, together, at most once a minute per agent, more often near the limit, and the rings get each read', async () => {
  driver.usageLimits = account(40);
  const client = await connect(host.port);
  await startChat();
  const session = driver.latest;
  const [a, b] = await Promise.all([callTool(session, 'usage_limits', { agent: 'fake' }), callTool(session, 'usage_limits', { agent: 'fake' })]);
  assert.equal(driver.limitsRead, 1, '同时来的两次查询只读一次');
  assert.deepEqual(JSON.parse(a.text).limits[0].windows[0].usedPercent, 40);
  assert.equal(JSON.parse(b.text).whenUsedUp, 'stop, go on once it resets');
  await waitFor(() => client.pushed.some(message => message.name === 'limits' && message.event === 'changed' && message.data.agent === 'fake'));

  clock = 20_000;
  await callTool(session, 'usage_limits', { agent: 'fake' });
  assert.equal(driver.limitsRead, 1, '一分钟之内不再读');
  driver.usageLimits = account(95);
  clock = 61_000;
  await callTool(session, 'usage_limits', { agent: 'fake' });
  assert.equal(driver.limitsRead, 2);
  clock = 81_000;
  await callTool(session, 'usage_limits', { agent: 'fake' });
  assert.equal(driver.limitsRead, 3, '快用完时 15 秒后就再读');
  client.socket.close();
});

test('a rule tries its steps in order when a turn runs out, leaves a line each time, and goes back once the first has usage', async () => {
  driver.usageLimits = account(100);
  other.usageLimits = account(100);
  const sent = await startChat();
  const session = driver.latest;
  const set = await callTool(session, 'usage_limit_rule', { steps: [{ do: 'switch', agent: 'other', model: 'small' }, { do: 'reset' }] });
  assert.equal(set.isError, false, set.text);
  // The other agent is used up too: its step is passed over, and a reset is used.
  session.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: null } });
  await waitFor(() => session.sent.length === 2, 5_000);
  assert.deepEqual(driver.resetsUsed, ['r1']);
  assert.equal(host.store.latestTurn(sent.conversationId)?.continuesTurn, sent.turnId);
  assert.deepEqual(ruleLines(sent.conversationId), ['额度规则：额度用完后依次：换成 Fake other Small，用一张重置卡；一直有效', 'Fake fake 额度用完：用了一张全量重置接着做']);
  // Out again, and the other agent has usage now: the conversation goes on there.
  other.usageLimits = account(10);
  clock = 61_000;
  session.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: null } });
  await waitFor(() => other.sessions.length === 1, 5_000);
  assert.equal(host.store.conversation(sent.conversationId)?.agent, 'other');
  assert.equal(ruleLines(sent.conversationId).at(-1), 'Fake fake 额度用完：换成 Fake other Small 接着做');
  // Once the first one has usage again, a finished turn takes the conversation back to it.
  driver.usageLimits = account(10);
  clock = 122_000;
  other.latest.end();
  await waitFor(() => host.store.conversation(sent.conversationId)?.agent === 'fake', 5_000);
  assert.equal(ruleLines(sent.conversationId).at(-1), 'Fake fake 额度恢复：下一轮换回它');
});

// A turn on the other agent took the conversation back to the first one while it was still out,
// as nothing in its read was a window: each message then failed once first.
test('the rule goes back to the first agent only once a read since it ran out shows usage, its balance where it has no windows', async () => {
  const balance = (remaining: number): UsageLimits => ({ plan: null, windows: [], checkedAt: new Date().toISOString(), balances: [{ id: 'key', label: 'key', used: null, remaining, unit: 'USD', expiresAt: null }] });
  driver.usageLimits = balance(0);
  const sent = await startChat();
  const set = await callTool(driver.latest, 'usage_limit_rule', { steps: [{ do: 'switch', agent: 'other' }] });
  assert.equal(set.isError, false, set.text);
  driver.latest.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: null } });
  await waitFor(() => other.sessions.length === 1, 5_000);
  clock = 61_000;
  other.latest.end();
  await waitFor(() => host.store.latestTurn(sent.conversationId)?.status === 'completed');
  await host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, conversationId: sent.conversationId, text: '下一条' });
  await waitFor(() => other.latest.sent.length === 2, 5_000);
  assert.equal(host.store.conversation(sent.conversationId)?.agent, 'other', '余额还是零，不换回');
  driver.usageLimits = balance(5);
  clock = 122_000;
  other.latest.end();
  await waitFor(() => host.store.conversation(sent.conversationId)?.agent === 'fake', 5_000);
  assert.equal(ruleLines(sent.conversationId).at(-1), 'Fake fake 额度恢复：下一轮换回它');
});

// Moving off and back started the first agent from its defaults again: a conversation set to ask
// before each action came back allowing everything where that agent's default does.
test('going back to the first agent, and ending the rule away from it, keeps the permissions and speed it had', async () => {
  driver.usageLimits = account(100);
  const sent = await host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'fake', kind: 'chat', permissionMode: 'default', fast: true }, text: '跑一个长任务' });
  const set = await callTool(driver.latest, 'usage_limit_rule', { steps: [{ do: 'switch', agent: 'other' }] });
  assert.equal(set.isError, false, set.text);
  const away = async () => {
    driver.latest.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: null } });
    await waitFor(() => host.store.conversation(sent.conversationId)?.agent === 'other', 5_000);
  };
  const kept = () => { const conversation = host.store.conversation(sent.conversationId)!; return [conversation.agent, conversation.permissionMode, conversation.fast === true]; };
  await away();
  driver.usageLimits = account(10);
  clock = 61_000;
  await waitFor(() => other.sessions.length === 1, 5_000);
  other.latest.end();
  await waitFor(() => host.store.conversation(sent.conversationId)?.agent === 'fake', 5_000);
  assert.deepEqual(kept(), ['fake', 'default', true], '换回时');
  // Out again, and the rule is cancelled while it runs on the other agent.
  await host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, conversationId: sent.conversationId, text: '下一条' });
  await waitFor(() => driver.sessions.length === 2, 5_000);
  driver.usageLimits = account(100);
  clock = 122_000;
  await away();
  const cancelled = await callTool(driver.latest, 'usage_limit_rule', { conversation: sent.conversationId, cancel: true });
  assert.equal(cancelled.text, 'Cancelled.');
  assert.deepEqual(kept(), ['fake', 'default', true], '取消规则时');
});

test('a rule set for another conversation for one turn ends with that turn; without a rule a turn that runs out only stops', async () => {
  driver.usageLimits = account(100);
  const coordinator = await startChat('协调');
  const worker = await startChat('干活');
  const set = await callTool(driver.sessions[0]!, 'usage_limit_rule', { conversation: worker.conversationId, steps: [{ do: 'reset' }], until: 'turn' });
  assert.equal(set.isError, false, set.text);
  assert.deepEqual(ruleLines(coordinator.conversationId), []);
  assert.equal(ruleLines(worker.conversationId).length, 1);
  driver.sessions[1]!.end();
  await waitFor(() => ruleLines(worker.conversationId).length === 2);
  assert.match(ruleLines(worker.conversationId)[1]!, /这一轮做完，已到期/);
  assert.equal(host.store.conversation(worker.conversationId)?.ext.limits && (host.store.conversation(worker.conversationId)!.ext.limits as { rule?: unknown }).rule, undefined);
  // No rule: nothing is done past the default.
  driver.sessions[0]!.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: null } });
  await new Promise(resolve => setTimeout(resolve, 2_500));
  assert.deepEqual(driver.resetsUsed, []);
  assert.deepEqual(ruleLines(coordinator.conversationId), []);
});

test('Antigravity pools match models by group: an empty Claude/GPT pool does not look free and an empty Gemini pool does not block Claude/GPT', async () => {
  other.models = [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: [] },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: [] }
  ];
  const quota = (geminiLeft: number, othersLeft: number) => parseUsage({
    command: {
      name: 'usage',
      data: {
        groups: [
          { name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: geminiLeft, reset_time: '2026-12-20T00:00:00Z' }] },
          { name: 'Claude and GPT models', buckets: [{ window: '5h', remaining_fraction: othersLeft, reset_time: '2026-12-20T00:00:00Z' }] }
        ]
      }
    }
  }, new Date(Date.now() + clock))!;

  // Claude/GPT is empty, Gemini has room: skip Claude/GPT when choosing a backup, and do not bounce back while it stays empty.
  other.usageLimits = quota(0.8, 0);
  const backup = await startChat('丙');
  const setBackup = await callTool(driver.latest, 'usage_limit_rule', {
    steps: [{ do: 'switch', agent: 'other', model: 'claude-opus-5-5' }, { do: 'switch', agent: 'other', model: 'gemini-4-neon' }]
  });
  assert.equal(setBackup.isError, false, setBackup.text);
  driver.latest.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: null } });
  await waitFor(() => other.sessions.length === 1, 5_000);
  assert.equal(host.store.conversation(backup.conversationId)?.model, 'gemini-4-neon', 'Claude/GPT 已满，应跳过它切到 Gemini');
  other.latest.end();

  clock = 61_000;
  other.usageLimits = quota(0.8, 0);
  const first = await host.service.send({
    requestId: crypto.randomUUID(), from: { kind: 'user' },
    create: { agent: 'other', kind: 'chat', model: 'claude-opus-5-5' }, text: '甲'
  });
  const firstSession = other.latest;
  const setA = await callTool(firstSession, 'usage_limit_rule', {
    steps: [{ do: 'switch', agent: 'other', model: 'gemini-4-neon' }]
  });
  assert.equal(setA.isError, false, setA.text);
  firstSession.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: null } });
  await waitFor(() => host.store.conversation(first.conversationId)?.model === 'gemini-4-neon' && firstSession.sent.length === 2, 5_000);
  clock = 122_000;
  other.usageLimits = quota(0.7, 0);
  const readsBefore = other.limitsRead;
  firstSession.end();
  await waitFor(() => other.limitsRead > readsBefore, 5_000);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(host.store.conversation(first.conversationId)?.model, 'gemini-4-neon', 'Claude/GPT 仍满，不能误报恢复换回');

  // Gemini is empty, Claude/GPT has room: switch to Claude/GPT instead of treating Gemini's window as all models.
  clock = 183_000;
  other.usageLimits = quota(0, 0.8);
  const second = await host.service.send({
    requestId: crypto.randomUUID(), from: { kind: 'user' },
    create: { agent: 'other', kind: 'chat', model: 'gemini-4-neon' }, text: '乙'
  });
  const secondSession = other.latest;
  const setB = await callTool(secondSession, 'usage_limit_rule', {
    steps: [{ do: 'switch', agent: 'other', model: 'claude-opus-5-5' }]
  });
  assert.equal(setB.isError, false, setB.text);
  secondSession.end('failed', { failure: { class: 'usage_limit', message: '额度用完', resetAt: null } });
  await waitFor(() => host.store.conversation(second.conversationId)?.model === 'claude-opus-5-5', 5_000);
});

test("OpenCode Go's meters become windows", () => {
  const read = parseOpenCodeUsage({ usage: {
    rolling: { status: 'ok', percent: 30, resetsAt: '2026-11-21T15:00:00.000Z' },
    weekly: { status: 'rate-limited', percent: 99, resetsAt: '2026-11-23T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 50, resetsAt: '2026-12-01T00:00:00.000Z' }
  } }, new Date('2026-11-21T12:00:00.000Z'))!;
  assert.deepEqual(read.windows.map(window => [window.id, window.usedPercent, window.windowMinutes]), [['rolling', 30, 300], ['weekly', 100, 10_080], ['monthly', 50, 43_200]]);
  assert.equal(parseOpenCodeUsage({ type: 'error' }, new Date()), null);
});

test('the Go key is found where OpenCode 2 keeps a sign-in made with its own command', async () => {
  const data = temporaryDirectory();
  const empty = temporaryDirectory();
  const folder = data.path;
  mkdirSync(join(folder, 'opencode'));
  // The table as OpenCode 2.4.5 made it on `opencode auth login opencode-go` (2026-12-07).
  const db = new DatabaseSync(join(folder, 'opencode', 'opencode.db'));
  db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT NOT NULL, label TEXT NOT NULL, value TEXT NOT NULL, connector_id TEXT, method_id TEXT, active INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)');
  db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)').run('a', 'opencode-go', 'OpenCode Go', JSON.stringify({ type: 'key', key: 'old-key' }), 0, 1, 1);
  db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)').run('b', 'opencode-go', 'OpenCode Go', JSON.stringify({ type: 'key', key: 'test-key' }), 1, 2, 2);
  db.close();
  assert.equal(await openCodeKey({ XDG_DATA_HOME: folder }), 'test-key');
  // A broken or empty legacy auth.json must not block reading the database or env key.
  writeFileSync(join(folder, 'opencode', 'auth.json'), '{broken');
  assert.equal(await openCodeKey({ XDG_DATA_HOME: folder }), 'test-key');
  mkdirSync(join(empty.path, 'opencode'), { recursive: true });
  writeFileSync(join(empty.path, 'opencode', 'auth.json'), '');
  assert.equal(await openCodeKey({ XDG_DATA_HOME: empty.path, OPENCODE_API_KEY: 'env-key' }), 'env-key');
  assert.equal(await openCodeKey({ XDG_DATA_HOME: empty.path }), null);
  data.remove();
  empty.remove();
});
