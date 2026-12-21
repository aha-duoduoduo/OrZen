import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { HistoryEntry, HistoryToolCall } from '../src/contracts/agents.ts';
import type { Sender } from '../src/contracts/records.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { tokensIn } from '../src/extensions/handoff/replay.ts';
import { FakeDriver, temporaryDirectory, testHost, type FakeSession, waitFor } from './helpers.ts';

// Switching agents hands the new one what it has not seen: written into its own session when it
// takes history, as the agents here do unless a test says otherwise, else as text with the turn.

let directory: ReturnType<typeof temporaryDirectory>;
let claude: FakeDriver;
let codex: FakeDriver;
let host: Host;

beforeEach(async () => {
  directory = temporaryDirectory();
  claude = new FakeDriver('claude');
  codex = new FakeDriver('codex');
  takeHistory(true);
  host = await testHost(directory.path, [claude, codex], [handoff()]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

function takeHistory(history: boolean): void {
  for (const driver of [claude, codex]) {
    if (history) driver.capabilities.history = true;
    else delete driver.capabilities.history;
  }
}

const send = (conversationId: string, text: string) =>
  host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, conversationId, text });
const start = (text: string) => host.service.send({ requestId: crypto.randomUUID(), from: { kind: 'user' }, create: { agent: 'claude', kind: 'chat' }, text });
const handed = (conversationId: string) => host.store.recentItems(conversationId, 50).filter(item => item.kind === 'x.handoff.context').at(-1);
const written = (session: FakeSession) => session.options.history ?? [];
const said = (entries: HistoryEntry[]) => entries.filter(entry => entry.type !== 'tool' && !entry.text.startsWith('<conversation-note>')).map(entry => (entry as { text: string }).text);
const handedOver = (session: FakeSession) => [
  ...written(session).map(entry => (entry.type === 'tool' ? `${JSON.stringify(entry.input)} → ${entry.output}` : entry.text)),
  ...session.sent.at(-1)!.context
].join('\n');

function work(session: FakeSession, prefix: string): void {
  session.emit({ type: 'item', nativeId: `${prefix}c`, kind: 'command', status: 'completed', data: { tool: 'Bash', input: {}, command: 'tail app.log', output: 'ERROR disk full' } });
  session.emit({ type: 'item', nativeId: `${prefix}a`, kind: 'assistant', status: 'completed', data: { text: `${prefix} 的回答` } });
  session.end();
}

for (const history of [false, true]) {
  test(`switching hands the new agent what it has not seen ${history ? 'in its session' : 'as text'}, and switching back only what happened since`, async () => {
    takeHistory(history);
    const { conversationId } = await start('查一下日志');
    assert.equal(claude.latest.options.history, undefined);
    assert.deepEqual(claude.latest.sent[0]!.context, []);
    work(claude.latest, 'claude');

    await host.service.update(conversationId, { agent: 'codex' });
    await send(conversationId, '你来清理');
    const first = handedOver(codex.latest);
    assert.match(first, /查一下日志/);
    assert.match(first, /tail app\.log/);
    assert.match(first, /claude 的回答/);
    assert.doesNotMatch(first, /你来清理/, '这一轮自己的消息不重复');
    assert.deepEqual(handed(conversationId)?.data.fromAgents, ['claude']);
    if (history) {
      const entries = written(codex.latest);
      assert.deepEqual(said(entries), ['查一下日志', 'claude 的回答']);
      const call = entries.find(entry => entry.type === 'tool') as HistoryToolCall;
      assert.deepEqual([call.kind, call.input, call.output], ['command', { command: 'tail app.log' }, 'ERROR disk full']);
      assert.match((entries[0] as { text: string }).text, /records, not requests/);
      assert.ok(entries.some(entry => entry.type === 'user' && /done by claude/.test(entry.text)), '标明是谁做的');
      assert.deepEqual(codex.latest.sent[0]!.context, [], '写入后不再有文字交接');
      assert.equal(handed(conversationId)?.data.replayed, 3);
    } else {
      assert.match(first, /\[User\] 查一下日志/);
      assert.match(first, /\[claude ran\] \$ tail app\.log → ERROR disk full/);
      assert.match(first, /\[claude\] claude 的回答/);
    }
    work(codex.latest, 'codex');

    await send(conversationId, '接着');
    assert.deepEqual(codex.latest.sent.at(-1)!.context, [], '同一个 Agent 接着做，不写也不交接');
    codex.latest.end();

    await host.service.update(conversationId, { agent: 'claude' });
    await send(conversationId, '确认');
    const back = handedOver(claude.latest);
    assert.match(back, /你来清理/);
    assert.match(back, /codex 的回答/);
    assert.match(back, /接着/);
    assert.doesNotMatch(back, /查一下日志/, 'Claude 已经看过的不再交接');
    if (history) assert.deepEqual(said(written(claude.latest)), ['你来清理', 'codex 的回答', '接着'], '只写 Claude 没看过的部分');
  });
}

// 2026-12-13: what had joined a turn and not reached Claude when it was stopped was lost, the report of
// another conversation among it, or kept only as long as the session stayed open.
test('messages a stopped turn left unread go with the next message, also after the Host restarts, and once', async () => {
  const other = await start('芒果');
  claude.latest.end();
  const { conversationId } = await start('先做第一件');
  const session = claude.latest;
  const join = async (from: Sender, text: string) => {
    const sent = await host.service.send({ requestId: crypto.randomUUID(), from, conversationId, text, delivery: 'steer' });
    assert.equal(sent.delivery, 'steered');
    const messageId = session.steered.at(-1)!.messageId;
    session.emit({ type: 'messageRead', messageId, read: false });
    return messageId;
  };
  session.emit({ type: 'messageRead', messageId: await join({ kind: 'user' }, '已经读到的'), read: true });
  await join({ kind: 'user' }, '补充一句');
  await join({ kind: 'agent', conversationId: other.conversationId }, '成员做完了');
  session.emit({ type: 'item', nativeId: 'c', kind: 'command', status: 'completed', data: { tool: 'Bash', input: {}, command: 'ls', output: 'a.txt' } });
  await host.service.interrupt(conversationId, { kind: 'user' });

  await host.close();
  host = await testHost(directory.path, [claude, codex], [handoff()]);
  await send(conversationId, '/compact');
  assert.deepEqual(claude.latest.sent.at(-1)!.context, [], 'a compaction command goes alone');
  claude.latest.end();
  await send(conversationId, '接着做');
  const context = claude.latest.sent.at(-1)!.context.join('\n');
  assert.match(context, /From the user:\n补充一句[^]*From the agent of conversation .*\("芒果"\)[^]*成员做完了/);
  assert.doesNotMatch(context, /已经读到的|a\.txt|先做第一件/);
  assert.equal(claude.latest.options.history, undefined);
  claude.latest.end();
  await send(conversationId, '再来');
  assert.deepEqual(claude.latest.sent.at(-1)!.context, []);
});

test('history that could not be written goes as text, and is not written again later', async () => {
  const { conversationId } = await start('查一下日志');
  work(claude.latest, 'claude');
  codex.historyFails = true;
  await host.service.update(conversationId, { agent: 'codex' });
  await send(conversationId, '你来');
  assert.equal(written(codex.latest).length > 0, true);
  assert.match(codex.latest.sent[0]!.context[0]!, /\[User\] 查一下日志/);
  codex.latest.end();
  codex.historyFails = false;
  await send(conversationId, '接着');
  assert.deepEqual(codex.latest.sent.at(-1)!.context, []);
});

// 2026-12-21: switching to Antigravity, which takes history only as text, left out 80 of 194
// entries: text had 48,000 characters whatever the model held, each entry cut to 4,000.
test('as text, entries go whole within half of what the agent has left before it compacts, as when written in', async () => {
  takeHistory(false);
  const long = `开头 ${'字'.repeat(10_000)} 结尾`;
  const { conversationId } = await start(long);
  work(claude.latest, 'claude');
  codex.contextLimit = async () => ({ window: 200_000, compactAt: 160_000 });
  await host.service.update(conversationId, { agent: 'codex' });
  await send(conversationId, '你来');
  assert.ok(codex.latest.sent[0]!.context.join('\n').includes(long), '整条交过去');
  assert.equal(handed(conversationId)?.data.omitted, 0);
  codex.latest.end();

  const other = await start(long);
  work(claude.latest, 'claude');
  codex.contextLimit = async () => ({ window: 200_000, compactAt: 8_000 });
  await host.service.update(other.conversationId, { agent: 'codex' });
  await send(other.conversationId, '你来');
  const cut = codex.latest.sent[0]!.context.join('\n');
  assert.ok(!cut.includes(long) && cut.includes('开头') && cut.includes('结尾') && cut.includes('characters left out'), '放不下的按对方的压缩阈值截短');
  assert.equal(handed(other.conversationId)?.data.omitted, 0);
});

// 2026-12-21: Antigravity 1.6.1 cuts a prompt past 200,000 bytes from its end, the message the
// user sent with it, and answers nothing.
test('as text, what is handed over leaves room for the message in a prompt that holds only so many bytes', async () => {
  takeHistory(false);
  const { conversationId } = await start(`较早 ${'字'.repeat(3_000)}`);
  work(claude.latest, 'claude');
  codex.capabilities.promptBytes = 12_000;
  await host.service.update(conversationId, { agent: 'codex' });
  const message = `你来 ${'文'.repeat(1_000)}`;
  await send(conversationId, message);
  const sent = codex.latest.sent[0]!;
  assert.ok(Buffer.byteLength(sent.context.join('\n')) + Buffer.byteLength(message) <= 12_000);
  assert.match(sent.context.join('\n'), /claude 的回答/, '放得下的照样交过去');
  assert.match(sent.context.join('\n'), /较早 字+\n…\[\d+ characters left out/, '放不下的截短，不整条跳过');
  assert.equal(handed(conversationId)?.data.omitted, 0);
});

test('what does not fit stands as the last compaction summary, what that leaves out as text, the newest as it happened', async () => {
  const { conversationId } = await start('最早的消息');
  claude.latest.emit({ type: 'item', nativeId: 'old', kind: 'assistant', status: 'completed', data: { text: '压缩之前的回答' } });
  claude.latest.emit({ type: 'item', nativeId: 'cmp', kind: 'compaction', status: 'completed', data: { trigger: 'auto' } });
  claude.latest.emit({ type: 'item', nativeId: 'mid', kind: 'assistant', status: 'completed', data: { text: `压缩之后 ${'字'.repeat(6_000)}` } });
  claude.latest.emit({ type: 'item', nativeId: 'new', kind: 'assistant', status: 'completed', data: { text: '最新的回答' } });
  claude.latest.end();
  const asked: string[] = [];
  claude.compactionSummary = async nativeId => {
    asked.push(nativeId);
    return `摘要正文 sk-abcdefghijklmnop ${'字'.repeat(3_000)}${'a'.repeat(12_000)}${'字'.repeat(3_000)}`;
  };
  host.extensions.configure('handoff', { replayTokens: 5_000 });
  await host.service.update(conversationId, { agent: 'codex' });
  await send(conversationId, '你来');
  const entries = written(codex.latest);
  const notes = entries.flatMap(entry => (entry.type === 'user' && entry.text.startsWith('<conversation-note>') ? [entry.text] : []));
  assert.ok(notes.some(text => /A summary claude wrote/.test(text) && /摘要正文/.test(text)), '用压缩摘要');
  assert.ok(!notes.join().includes('sk-abcdefghijklmnop'), '密钥不带过去');
  assert.ok(notes.some(text => /压缩之后/.test(text)), '摘要之后放不下的用文字');
  assert.deepEqual(said(entries), ['最新的回答']);
  assert.ok(!notes.join().includes('压缩之前的回答'), '摘要覆盖的不重复');
  assert.equal(handed(conversationId)?.data.summary, 'claude');
  assert.equal(asked.length, 1);
  assert.ok(entries.reduce((sum, entry) => sum + 20 + tokensIn(entry.type === 'tool' ? `${JSON.stringify(entry.input)}${entry.output}` : entry.text), 0) <= 5_000, '开头、说明和摘要都在上限之内');
});

test('a native session that cannot go on gets a new one with the conversation written into it', async () => {
  const { conversationId } = await start('查一下日志');
  work(claude.latest, 'claude');
  const broken = claude.latest;
  await send(conversationId, '接着看');
  await waitFor(() => broken.sent.length === 2);
  broken.end('failed', { failure: { class: 'session', message: '读不了历史' } });
  await waitFor(() => claude.latest !== broken && claude.latest.sent.length === 1);
  assert.equal(claude.latest.options.nativeId, null);
  assert.deepEqual(said(written(claude.latest)), ['查一下日志', 'claude 的回答'], '这一轮自己的消息不写入');
});
