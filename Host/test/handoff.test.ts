import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Host } from '../src/app.ts';
import type { HistoryEntry, HistoryToolCall } from '../src/contracts/agents.ts';
import type { Sender } from '../src/contracts/records.ts';
import { handoff } from '../src/extensions/handoff/index.ts';
import { headAndTail, itemEntries, redacted } from '../src/extensions/handoff/replay.ts';
import { callTool, FakeDriver, temporaryDirectory, testHost, type FakeSession, upload, waitFor } from './helpers.ts';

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
  host.extensions.configure('handoff', { budget: 2_000 });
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
/// What the agent was handed for its latest turn, as text: what was written into its session and
/// what came with the turn.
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

  test(`the files of the handed-over messages go with the turn ${history ? 'in its session' : 'as text'}`, async () => {
    takeHistory(history);
    const image = await upload(host.port, 'screen.png', 'image/png', new Uint8Array([137, 80, 78, 71]));
    const notes = await upload(host.port, 'notes.txt', 'text/plain', '笔记');
    const first = await host.service.send({
      requestId: 'r1', from: { kind: 'user' }, create: { agent: 'claude', kind: 'chat' }, text: '看看这张图', attachmentIds: [image.id]
    });
    claude.latest.end();
    await host.service.send({ requestId: 'r2', from: { kind: 'user' }, conversationId: first.conversationId, text: '还有笔记', attachmentIds: [notes.id] });
    claude.latest.end();

    await host.service.update(first.conversationId, { agent: 'codex' });
    await send(first.conversationId, '你接着看');
    const input = codex.latest.sent[0]!;
    assert.deepEqual(input.attachments.map(attachment => attachment.name), ['screen.png', 'notes.txt'], '交接的附件按原来的顺序给它');
    assert.match(handedOver(codex.latest), /看看这张图 \(attached: screen\.png\)/);
    if (!history) assert.match(input.context[0]!, /files attached to them come with this message/);
    assert.equal(handed(first.conversationId)?.data.attachments, 2);
  });
}

test('the newest part is handed over as text when the history is longer than the budget, and the rest can be read', async () => {
  takeHistory(false);
  const first = await start('开始');
  for (let index = 0; index < 20; index += 1) {
    claude.latest.emit({ type: 'item', nativeId: `a${index}`, kind: 'assistant', status: 'completed', data: { text: `第 ${index} 段 ${'内容'.repeat(80)}` } });
  }
  claude.latest.end();
  await host.service.update(first.conversationId, { agent: 'codex' });
  await send(first.conversationId, '接手');
  const [context] = codex.latest.sent[0]!.context;
  assert.match(context!, /第 19 段/);
  assert.doesNotMatch(context!, /第 0 段/);
  assert.match(context!, /older entries are left out/);
  const latest = await callTool(codex.latest, 'conversation_history', { limit: 2 });
  const positions = latest.text.split('\n').map(line => Number(line.split('.')[0]));
  assert.equal(positions.length, 2);
  const earlier = await callTool(codex.latest, 'conversation_history', { before: 3 });
  assert.match(earlier.text, /^0\. \[User\] 开始/);
  assert.match(earlier.text, /第 0 段/);
});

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

test('writing history can be turned off, and the switch then goes as text', async () => {
  const { conversationId } = await start('查一下日志');
  work(claude.latest, 'claude');
  host.extensions.configure('handoff', { replay: false });
  await host.service.update(conversationId, { agent: 'codex' });
  await send(conversationId, '你来');
  assert.equal(codex.latest.options.history, undefined);
  assert.match(codex.latest.sent[0]!.context[0]!, /\[User\] 查一下日志/);
});

test('what does not fit stands as the last compaction summary, what that leaves out as text, the newest as it happened', async () => {
  const { conversationId } = await start('最早的消息');
  claude.latest.emit({ type: 'item', nativeId: 'old', kind: 'assistant', status: 'completed', data: { text: '压缩之前的回答' } });
  claude.latest.emit({ type: 'item', nativeId: 'cmp', kind: 'compaction', status: 'completed', data: { trigger: 'auto' } });
  claude.latest.emit({ type: 'item', nativeId: 'mid', kind: 'assistant', status: 'completed', data: { text: `压缩之后 ${'字'.repeat(600)}` } });
  claude.latest.emit({ type: 'item', nativeId: 'new', kind: 'assistant', status: 'completed', data: { text: '最新的回答' } });
  claude.latest.end();
  const asked: string[] = [];
  claude.compactionSummary = async nativeId => {
    asked.push(nativeId);
    return '摘要正文 sk-abcdefghijklmnop';
  };
  host.extensions.configure('handoff', { replayTokens: 200 });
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
});

test('a compaction whose summary cannot be had leaves the text', async () => {
  const { conversationId } = await start('最早的消息');
  claude.latest.emit({ type: 'item', nativeId: 'cmp', kind: 'compaction', status: 'completed', data: {} });
  claude.latest.emit({ type: 'item', nativeId: 'mid', kind: 'assistant', status: 'completed', data: { text: `长回答 ${'字'.repeat(4_000)}` } });
  claude.latest.end();
  claude.compactionSummary = async () => { throw new Error('额度用完了'); };
  host.extensions.configure('handoff', { replayTokens: 100 });
  await host.service.update(conversationId, { agent: 'codex' });
  await send(conversationId, '你来');
  const text = written(codex.latest).map(entry => (entry as { text: string }).text).join('\n');
  assert.match(text, /最早的消息/);
  assert.doesNotMatch(text, /A summary/);
  assert.equal(handed(conversationId)?.data.summary, null);
});


test('how much goes in follows where the agent compacts for this model, and what the session already holds', async () => {
  const conversationOf = async () => {
    const { conversationId } = await start('开始');
    for (let index = 0; index < 10; index += 1) {
      claude.latest.emit({ type: 'item', nativeId: `a${index}`, kind: 'assistant', status: 'completed', data: { text: `${index} ${'字'.repeat(3_000)}` } });
    }
    claude.latest.end();
    return conversationId;
  };
  const replayedWith = async (compactAt: number) => {
    const conversationId = await conversationOf();
    codex.contextLimit = async () => ({ window: compactAt * 2, compactAt });
    await host.service.update(conversationId, { agent: 'codex' });
    await send(conversationId, '接手');
    codex.latest.end();
    return handed(conversationId)?.data.replayed as number;
  };
  assert.equal(await replayedWith(200_000), 11, '放得下时全部写入');
  assert.equal(await replayedWith(40_000), 4, '阈值的一半是 2 万，其中七成原样写入');
  assert.equal(await replayedWith(12_000), 1, '阈值低的模型写得少');

  // What the session holds counts: coming back to a full one leaves less room.
  const conversationId = await conversationOf();
  codex.contextLimit = async () => ({ window: 200_000, compactAt: 100_000 });
  await host.service.update(conversationId, { agent: 'codex' });
  await send(conversationId, '接手');
  codex.latest.emit({ type: 'info', context: { usedTokens: 90_000, maxTokens: 200_000 } });
  codex.latest.end();
  claude.contextLimit = async () => ({ window: 200_000, compactAt: 100_000 });
  await host.service.update(conversationId, { agent: 'claude' });
  await send(conversationId, '回来');
  claude.latest.end();
  await send(conversationId, '继续写');
  for (let index = 10; index < 16; index += 1) claude.latest.emit({ type: 'item', nativeId: `b${index}`, kind: 'assistant', status: 'completed', data: { text: `${index} ${'字'.repeat(3_000)}` } });
  claude.latest.end();
  await host.service.update(conversationId, { agent: 'codex' });
  await send(conversationId, '再接手');
  assert.ok((handed(conversationId)?.data.replayed as number) < 6, '只剩 1 万的空间，一半是 5 千');
});

test('a model that says nothing gets a cautious limit, and one whose limit cannot be read too', async () => {
  const { conversationId } = await start('开始');
  for (let index = 0; index < 30; index += 1) claude.latest.emit({ type: 'item', nativeId: `a${index}`, kind: 'assistant', status: 'completed', data: { text: `${index} ${'字'.repeat(3_000)}` } });
  claude.latest.end();
  codex.contextLimit = async () => { throw new Error('读不出来'); };
  await host.service.update(conversationId, { agent: 'codex' });
  await send(conversationId, '接手');
  assert.ok((handed(conversationId)?.data.replayed as number) < 30);
  assert.ok((handed(conversationId)?.data.replayed as number) > 5);
});


test('a tool item keeps its whole output up to the limit, cut in the middle', () => {
  const item = { id: 'i1', kind: 'tool', status: 'failed', data: { tool: 'mcp__x__y', input: { a: 1 }, output: `start ${'-'.repeat(100)} end` } };
  const [entry] = itemEntries(item as never, 'codex', 40) as HistoryToolCall[];
  assert.equal(entry!.name, 'mcp__x__y');
  assert.equal(entry!.failed, true);
  assert.match(entry!.output, /^start .*\n.*left out.*\n.* end$/);
  assert.equal(headAndTail('short', 40), 'short');
  assert.equal(redacted('Authorization: Bearer abcdefgh12345 ok'), 'Authorization: [redacted] ok');
});

test('a silent-compaction agent summarizes when older history does not fit, both into a session and as text, and skips it when everything fits', async () => {
  claude.capabilities.silentCompaction = true;
  const asked: string[] = [];
  claude.compactionSummary = async nativeId => { asked.push(nativeId); return '上下文复述：暗号 RUBY-7'; };

  // Short history fits whole: no summary requested.
  const short = await start('简短的一句');
  work(claude.latest, 'claude');
  await host.service.update(short.conversationId, { agent: 'codex' });
  await send(short.conversationId, '接手');
  codex.latest.end();
  assert.equal(asked.length, 0);

  // Long history handed into a session that takes history.
  const long = await start('最早的消息');
  for (let index = 0; index < 4; index += 1) {
    claude.latest.emit({ type: 'item', nativeId: `s${index}`, kind: 'assistant', status: 'completed', data: { text: `段落 ${index} ${'字'.repeat(400)}` } });
  }
  claude.latest.end();
  host.extensions.configure('handoff', { replayTokens: 200 });
  await host.service.update(long.conversationId, { agent: 'codex' });
  await send(long.conversationId, '接手写入');
  assert.match(handedOver(codex.latest), /A summary claude wrote of its context/);
  assert.match(handedOver(codex.latest), /暗号 RUBY-7/);
  assert.equal(handed(long.conversationId)?.data.summary, 'claude');
  assert.equal(asked.length, 1);
  codex.latest.end();

  // Long history handed as text (agent without `history` capability).
  takeHistory(false);
  const asText = await start('最早的文字消息');
  for (let index = 0; index < 10; index += 1) {
    claude.latest.emit({ type: 'item', nativeId: `t${index}`, kind: 'assistant', status: 'completed', data: { text: `文字段 ${index} ${'字'.repeat(300)}` } });
  }
  claude.latest.end();
  await host.service.update(asText.conversationId, { agent: 'codex' });
  await send(asText.conversationId, '接手文字');
  const [context] = codex.latest.sent[0]!.context;
  assert.match(context!, /A summary claude wrote of its context/);
  assert.match(context!, /暗号 RUBY-7/);
  assert.equal(handed(asText.conversationId)?.data.summary, 'claude');
  assert.equal(asked.length, 2);
});

test('a summary is skipped without caching when too little of the turn deadline remains, and runs when time allows', async () => {
  await host.close();
  claude.capabilities.silentCompaction = true;
  let calls = 0;
  let receivedTimeout: number | undefined;
  claude.compactionSummary = async (_nativeId, _cwd, options) => {
    calls += 1;
    receivedTimeout = options?.timeoutMs;
    return '复述内容：保留';
  };
  // Reserve 44s out of the 45s hand-over deadline so the first handoff has too little time left.
  host = await testHost(directory.path, [claude, codex], [handoff({ openReserveMs: 44_000 })]);
  host.extensions.configure('handoff', { replayTokens: 200 });
  const long = await start('最早的消息');
  for (let index = 0; index < 4; index += 1) {
    claude.latest.emit({ type: 'item', nativeId: `r${index}`, kind: 'assistant', status: 'completed', data: { text: `段落 ${index} ${'字'.repeat(400)}` } });
  }
  claude.latest.end();
  await host.service.update(long.conversationId, { agent: 'codex' });
  await send(long.conversationId, '剩余时间不够');
  assert.equal(calls, 0, '剩余时间低于预留时不发起复述');
  assert.equal(handed(long.conversationId)?.data.summary, null);
  codex.latest.end();

  // With normal reserve on a fresh Host over the same store, the uncached state can still be summarized.
  const pi = new FakeDriver('pi');
  pi.capabilities.history = true;
  await host.close();
  host = await testHost(directory.path, [claude, codex, pi], [handoff({ openReserveMs: 12_000, summaryTimeoutMs: 25_000 })]);
  host.extensions.configure('handoff', { replayTokens: 200 });
  await host.service.update(long.conversationId, { agent: 'pi' });
  await send(long.conversationId, '现在有时间了');
  assert.equal(calls, 1);
  assert.ok(receivedTimeout !== undefined && receivedTimeout > 0 && receivedTimeout <= 25_000);
  assert.equal(handed(long.conversationId)?.data.summary, 'claude');
  pi.latest.end();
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
