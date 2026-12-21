import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import type { HistoryEntry } from '../src/contracts/agents.ts';
import { deepSeekHistory, zstdFrames } from '../src/agents/acp/deepseek-history.ts';
import { appendToDeepSeek, projectKey } from '../src/agents/acp/deepseek-replay.ts';
import { appendToOpenCode } from '../src/agents/acp/opencode-replay.ts';
import { temporaryDirectory } from './helpers.ts';

// Writing into another program's session: what it reads back is the contract, and a session it
// cannot read is lost to the user. The samples are trimmed from real sessions of DeepSeek Harness
// 0.3.0-rc.4 and OpenCode 2.6.4 (2026-12-21) with made-up text.

const HISTORY: HistoryEntry[] = [
  { type: 'user', text: '<conversation-note>\nearlier parts follow\n</conversation-note>' },
  { type: 'user', text: 'Find the error in the log.' },
  { type: 'tool', id: 'item-1', kind: 'command', name: 'Bash', input: { command: 'tail app.log' }, output: 'ERROR disk full' },
  { type: 'tool', id: 'item-2', kind: 'other', name: 'Read', input: { path: 'missing.txt' }, output: '', failed: true },
  { type: 'assistant', text: 'The disk is full.' }
];

const SAMPLE_ID = '00000000-0000-4000-8000-000000000001';
const records = (file: string) => zstdFrames(readFileSync(file)).flatMap(frame => zstdDecompressSync(frame).toString('utf8').split('\n').filter(Boolean)).map(line => JSON.parse(line));

function deepSeekHome(): { home: string; file: string; remove: () => void } {
  const directory = temporaryDirectory();
  const folder = join(directory.path, 'sessions', projectKey('/work'), SAMPLE_ID);
  mkdirSync(folder, { recursive: true });
  const [header, ...events] = readFileSync(join(import.meta.dirname, 'fixtures', 'deepseek-session.jsonl'), 'utf8').split('\n').filter(Boolean);
  const file = join(folder, 'session.v4.jsonl.zstd');
  writeFileSync(file, Buffer.concat([zstdCompressSync(`${header}\n`), zstdCompressSync(`${events.join('\n')}\n`)]));
  return { home: directory.path, file, remove: directory.remove };
}

function assertReadable(log: Record<string, any>[]): void {
  assert.equal(log[0]!.type, 'session');
  log.slice(1).forEach((event, index) => assert.equal(event.seq, index, 'seq 从 0 连续'));
  const calls = new Map(log.filter(event => event.type === 'tool/call').map(event => [event.seq, event.data.callId]));
  for (const event of log.filter(event => event.surfaceOp)) {
    const message = event.type === 'user/message' ? event.data : event.data.message;
    assert.ok(message.id && message.source?.kind && Array.isArray(message.content));
    if (event.type === 'assistant/message') assert.ok(message.source.provider && message.source.model && Array.isArray(event.data.stream));
    if (event.type === 'tool/result') assert.equal(calls.get(event.sourceEventSeqs[0]), message.toolCallId, '结果对上它的调用');
  }
  const users = new Set(log.filter(event => event.type === 'user/message').map(event => event.seq));
  for (const event of log.filter(event => event.data?.messageSeqs)) assert.ok(event.data.messageSeqs.every((seq: number) => users.has(seq)), '标题指向用户消息');
}

test('DeepSeek: history goes after what the session had, as turns it reads back, and a log whose last write did not finish is left alone', async () => {
  const { home, file, remove } = deepSeekHome();
  try {
    assert.equal(await appendToDeepSeek(home, SAMPLE_ID, '/work', HISTORY), SAMPLE_ID);
    const log = records(file);
    assertReadable(log);
    const read = await deepSeekHistory(async () => ({ DSH_HOME: home })).read(SAMPLE_ID);
    assert.equal(read.turns.length, 3, '原有一轮，加上两条用户消息各开一轮');
    const last = log.filter(event => event.type === 'turn/start').map(event => event.data.turn);
    assert.deepEqual(last, [1, 2, 3]);
    assert.ok(log.some(event => event.type === 'tool/result' && event.data.message.isError && event.data.message.content[0].text === '(failed, no output)'));

    const before = readFileSync(file);
    appendFileSync(file, zstdCompressSync('{"type":"turn/start"}\n').subarray(0, 9));
    const torn = readFileSync(file);
    await assert.rejects(appendToDeepSeek(home, SAMPLE_ID, '/work', HISTORY), /没有完成/);
    assert.deepEqual(readFileSync(file), torn);
    assert.ok(before.length < torn.length);
  } finally {
    remove();
  }
});

test('DeepSeek: nothing is written while DeepSeek holds the session\'s lock, or into a turn it has not ended', async () => {
  const { home, file, remove } = deepSeekHome();
  const holder = spawn('perl', ['-MFcntl=:flock', '-e', 'open(my $f, ">>", $ARGV[0]); flock($f, LOCK_EX); $| = 1; print "locked\\n"; <STDIN>;', join(dirname(file), 'session.lock')], { stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    await new Promise(resolve => holder.stdout.once('data', resolve));
    const before = readFileSync(file);
    await assert.rejects(appendToDeepSeek(home, SAMPLE_ID, '/work', HISTORY), /正在用/);
    assert.deepEqual(readFileSync(file), before);
    holder.stdin.end();
    await once(holder, 'exit');
    appendFileSync(file, zstdCompressSync(`${JSON.stringify({ type: 'turn/start', seq: records(file).length - 1, data: { turn: 2 } })}\n`));
    const unfinished = readFileSync(file);
    await assert.rejects(appendToDeepSeek(home, SAMPLE_ID, '/work', HISTORY), /没有正常结束/);
    assert.deepEqual(readFileSync(file), unfinished);
  } finally {
    holder.kill();
    remove();
  }
});

// Both read fine before, and DeepSeek Harness 0.3.0-rc.4 refuses them once anything follows.
test('DeepSeek: a log with an empty line, or whose first message is not yet its system prompt, is left alone', async () => {
  for (const change of [
    (text: string) => `${text}\n`,
    (text: string) => text.split('\n').filter(line => !line.includes('"system/message"')).map((line, index) => index ? line.replace(/"seq":(\d+)/, (_, seq) => `"seq":${Number(seq) > 7 ? Number(seq) - 1 : seq}`) : line).join('\n')
  ]) {
    const { home, file, remove } = deepSeekHome();
    try {
      const [header, ...events] = zstdFrames(readFileSync(file)).map(part => zstdDecompressSync(part).toString('utf8'));
      writeFileSync(file, Buffer.concat([zstdCompressSync(header!), zstdCompressSync(change(events.join('')))]));
      const before = readFileSync(file);
      await assert.rejects(appendToDeepSeek(home, SAMPLE_ID, '/work', HISTORY));
      assert.deepEqual(readFileSync(file), before);
    } finally {
      remove();
    }
  }
});

test('DeepSeek: a new session is its header in a frame of its own, then the history, in the folder of its working directory', async () => {
  const { home, remove } = deepSeekHome();
  try {
    const id = await appendToDeepSeek(home, null, '/work/a b', HISTORY);
    const folder = join(home, 'sessions', '--work-a~0020b--', id);
    assert.deepEqual(readdirSync(folder).sort(), ['session.lock', 'session.v4.jsonl.zstd']);
    const file = join(folder, 'session.v4.jsonl.zstd');
    assert.equal(zstdDecompressSync(zstdFrames(readFileSync(file))[0]!).toString('utf8').split('\n').filter(Boolean).length, 1, '头单独一帧');
    const log = records(file);
    assert.deepEqual([log[0]!.id, log[0]!.cwd, log[0]!.version], [id, '/work/a b', 4]);
    assertReadable(log);
  } finally {
    remove();
  }
});

function openCode(back?: (sent: Record<string, any>) => Record<string, any>) {
  const sample = readFileSync(join(import.meta.dirname, 'fixtures', 'opencode-session.json'), 'utf8');
  const calls: string[][] = [];
  let imported: Record<string, any> | null = null;
  const run = async (args: string[]) => {
    calls.push(args);
    if (args[1] === 'import') {
      imported = JSON.parse(readFileSync(args.at(-1)!, 'utf8'));
      return `Imported session: ${imported!.info.id}`;
    }
    if (args[1] === 'export') return args[2] === imported?.info.id ? JSON.stringify(back ? back(imported!) : imported) : sample;
    return '';
  };
  return { run, calls, imported: () => imported!, old: JSON.parse(sample) };
}

test('OpenCode: what the session had and the history are imported as a new session, every message with a new rising id, and the old one is never touched', async () => {
  const { run, calls, imported, old } = openCode();
  const id = await appendToOpenCode(run, old.info.id, '/work', null, HISTORY);
  const session = imported();
  assert.equal(session.info.id, id);
  assert.match(id, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  assert.notEqual(id, old.info.id);
  const ids = session.messages.map((message: { id: string }) => message.id);
  assert.deepEqual([...ids].sort(), ids, '编号按顺序上升');
  assert.ok(ids.every((value: string) => /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(value) && !old.messages.some((message: { id: string }) => message.id === value)));
  assert.deepEqual(session.messages.slice(0, old.messages.length).map((message: Record<string, unknown>) => ({ ...message, id: null })),
    old.messages.map((message: Record<string, unknown>) => ({ ...message, id: null })), '原有的原样保留');
  const added = session.messages.slice(old.messages.length);
  assert.deepEqual(added.map((message: { type: string }) => message.type), ['user', 'user', 'assistant', 'assistant', 'assistant', 'idle']);
  assert.deepEqual(added[2].content[0].state, { status: 'completed', input: { command: 'tail app.log' }, content: [{ type: 'text', text: 'ERROR disk full' }], metadata: {} });
  assert.equal(added[2].content[0].name, 'shell');
  assert.deepEqual(added[3].content[0].state.error, { type: 'tool.execution', message: '(failed, no output)' });
  assert.deepEqual(added[2].model, old.info.model);
  assert.deepEqual(calls.map(args => args.slice(0, 2).join(' ')), ['session export', 'session import', 'session export']);
  assert.deepEqual(calls[1]!.slice(2, 4), ['--directory', '/work']);
});

test('OpenCode: a new session that reads back with a message missing or out of place is not used', async () => {
  for (const change of [(messages: unknown[]) => messages.slice(1), (messages: unknown[]) => [messages[1], messages[0], ...messages.slice(2)]]) {
    const { run, old } = openCode(sent => ({ ...sent, messages: change(sent.messages) }));
    await assert.rejects(appendToOpenCode(run, old.info.id, '/work', null, HISTORY), /读回/);
  }
});

test('OpenCode: a new session takes the conversation\'s model, and none is written without one', async () => {
  const { run, imported } = openCode();
  await appendToOpenCode(run, null, '/work', 'opencode/big-pickle', HISTORY);
  assert.deepEqual(imported().info.model, { providerID: 'opencode', id: 'big-pickle' });
  assert.deepEqual(imported().info.location, { directory: '/work' });
  await assert.rejects(appendToOpenCode(openCode().run, null, '/work', null, HISTORY), /模型/);
});
