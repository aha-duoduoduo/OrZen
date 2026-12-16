import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, test } from 'node:test';
import { deepSeekFlavor } from '../src/agents/acp/deepseek.ts';
import { deepSeekLimits } from '../src/agents/acp/deepseek-balance.ts';
import { deepSeekHistory } from '../src/agents/acp/deepseek-history.ts';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import type { Host } from '../src/app.ts';
import { temporaryDirectory, testHost, waitFor } from './helpers.ts';

// DeepSeek Harness: its own session files read back, and OrZen's full access on an agent without
// modes. Made-up sessions only.

let directory: ReturnType<typeof temporaryDirectory>;
const hosts: Host[] = [];
beforeEach(() => { directory = temporaryDirectory(); });
afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.close()));
  directory.remove();
});

const t0 = Date.UTC(2026, 0, 2, 3, 4, 5);
/// A session log as DeepSeek Harness 0.2 writes it: one JSON record a line, a zstd frame per write.
function session(home: string, id: string, cwd: string, records: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
  const folder = join(home, 'sessions', cwd.replace(/\//g, '-'), id);
  mkdirSync(folder, { recursive: true });
  const lines = [{ type: 'session', version: 4, id, createdAt: t0, cwd, delegationDepth: 0, ...extra }, ...records].map(record => `${JSON.stringify(record)}\n`);
  writeFileSync(join(folder, 'session.v4.jsonl.zstd'), Buffer.concat(lines.map(line => zstdCompressSync(Buffer.from(line)))));
}
const user = (seq: number, id: string, text: string) => ({ type: 'user/message', seq, time: t0 + seq * 1000, data: { content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user', id } });

test('its session files read back as they ran: turns, a command, answers, times and the model, subagents left out', async () => {
  const home = directory.path;
  const cwd = join(directory.path, 'work');
  session(home, 'one', cwd, [
    { type: 'turn/start', seq: 1, time: t0 + 1000, data: { turn: 1 } },
    user(2, 'm1', '甲乙'),
    { type: 'user/message', seq: 3, time: t0 + 3000, data: { content: [{ type: 'text', text: '运行环境' }], source: { kind: 'runtime-context' }, role: 'user', id: 'r1' } },
    { type: 'request/context', seq: 4, time: t0 + 4000, data: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
    { type: 'session/title', seq: 5, time: t0 + 5000, data: { title: '丙丁' } },
    { type: 'assistant/message', seq: 6, time: t0 + 6000, data: { message: { content: [{ type: 'thinking', thinking: '想一想' }, { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"echo lorem"}' }] } } },
    { type: 'tool/result', seq: 7, time: t0 + 7000, data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'lorem' }], isError: false } } },
    { type: 'assistant/message', seq: 8, time: t0 + 8000, data: { message: { content: [{ type: 'text', text: '好了' }] } } },
    { type: 'turn/end', seq: 9, time: t0 + 9000, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 10, time: t0 + 10000, data: { turn: 2 } },
    user(11, 'm2', '戊'),
    user(12, 'm3', '己'),
    { type: 'turn/end', seq: 13, time: t0 + 13000, data: { turn: 2, reason: { kind: 'cancelled' } } }
  ]);
  session(home, 'child', cwd, [user(1, 'x', '子代理')], { delegationDepth: 1 });
  const history = deepSeekHistory(async () => ({ DSH_HOME: home }), deepSeekFlavor.updates!());

  const listed = await history.list({ limit: 10 });
  assert.deepEqual(listed.map(entry => [entry.nativeId, entry.title, entry.cwd, entry.updatedAt]), [['one', '丙丁', cwd, new Date(t0 + 13000).toISOString()]]);
  const read = await history.read('one');
  assert.equal(read.model, '["deepseek-official","deepseek-v4-flash"]', 'as its ACP server names the model choice');
  assert.deepEqual(read.turns.map(turn => [turn.text, turn.status, turn.startedAt, turn.completedAt]), [
    ['甲乙', 'completed', new Date(t0 + 1000).toISOString(), new Date(t0 + 9000).toISOString()],
    ['戊', 'interrupted', new Date(t0 + 10000).toISOString(), new Date(t0 + 13000).toISOString()],
    ['己', 'interrupted', new Date(t0 + 10000).toISOString(), new Date(t0 + 13000).toISOString()]
  ]);
  assert.deepEqual(read.turns[0]!.items.map(item => [item.kind, item.data.command ?? item.data.text ?? null]),
    [['reasoning', '想一想'], ['command', 'echo lorem'], ['assistant', '好了']]);
  assert.equal(read.turns[0]!.items[1]!.status, 'completed');
});

test('a log of another version, or one it cannot read, is unreadable, not empty', async () => {
  const home = directory.path;
  const folder = join(home, 'sessions', 'w', 'two');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'session.v5.jsonl.zstd'), 'lorem');
  const history = deepSeekHistory(async () => ({ DSH_HOME: home }));
  await assert.rejects(history.list({ limit: 10 }), /会话格式变了/);
  writeFileSync(join(folder, 'session.v4.jsonl.zstd'), 'ipsum');
  await assert.rejects(history.list({ limit: 10 }), /会话格式变了/);
  assert.deepEqual(await deepSeekHistory(async () => ({ DSH_HOME: join(home, 'none') })).list({ limit: 10 }), [], 'never used: none');
});

// One log it could not read made the whole list fail, so none of its sessions could be imported,
// and reading one session failed on another's folder.
test('a log it cannot read is left out of the list and does not stop reading another, a write cut off at the end reads up to it', async () => {
  const home = directory.path;
  const cwd = join(directory.path, 'work');
  session(home, 'good', cwd, [user(1, 'm1', '甲'), { type: 'session/title', seq: 2, time: t0 + 2000, data: { title: '乙' } }]);
  const log = join(home, 'sessions', cwd.replace(/\//g, '-'), 'good', 'session.v4.jsonl.zstd');
  const { readFileSync, appendFileSync } = await import('node:fs');
  appendFileSync(log, zstdCompressSync(Buffer.from(`${JSON.stringify(user(3, 'm2', '丙'))}\n`)).subarray(0, 9));
  const broken = (id: string, name: string, bytes: Buffer | string) => {
    const folder = join(home, 'sessions', 'other', id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, name), bytes);
  };
  broken('empty', 'session.v4.jsonl.zstd', '');
  broken('cut', 'session.v4.jsonl.zstd', readFileSync(log).subarray(0, 20));
  broken('newer', 'session.v5.jsonl.zstd', 'lorem');
  const history = deepSeekHistory(async () => ({ DSH_HOME: home }));
  assert.deepEqual((await history.list({ limit: 10 })).map(entry => [entry.nativeId, entry.title]), [['good', '乙']]);
  assert.deepEqual((await history.read('good')).turns.map(turn => turn.text), ['甲']);
  await assert.rejects(history.read('newer'), /会话格式变了/);
  await assert.rejects(history.read('none'), /找不到/);
});

test('完全放开 on an agent with no modes allows what it asks without choosing a mode', async () => {
  const path = join(directory.path, 'agy');
  writeFileSync(path, `#!/bin/sh\nexec node --disable-warning=ExperimentalWarning ${join(import.meta.dirname, 'fake-agy.ts')} "$@"\n`);
  chmodSync(path, 0o755);
  const log = join(directory.path, 'agy.log');
  const driver = new AcpDriver({ id: 'deepseek', name: 'DeepSeek', command: path, args: ['acp'], env: { FAKE_AGY_LOG: log }, flavor: deepSeekFlavor },
    { environment: async () => process.env, hostVersion: 'test', dataDirectory: directory.path, log: () => undefined });
  const host = await testHost(directory.path, [driver], []);
  hosts.push(host);
  const sent = await host.service.send({
    requestId: 'one', from: { kind: 'user' }, text: '写文件', create: { agent: 'deepseek', kind: 'chat', permissionMode: 'bypassPermissions' }
  });
  const turn = await waitFor(() => { const found = host.store.turn(sent.turnId); return found && found.status !== 'running' && found.status !== 'queued' && found; }, 30_000);
  assert.equal(turn.status, 'completed');
  assert.equal(host.store.recentItems(sent.conversationId, 20).filter(item => item.kind === 'request').length, 0);
  assert.match(String(host.store.recentItems(sent.conversationId, 20).filter(item => item.kind === 'assistant').at(-1)?.data.text), /审批：allow/);
  const { readFileSync } = await import('node:fs');
  assert.equal(readFileSync(log, 'utf8').includes('"mode"'), false, 'no mode chosen');
});

// Its key must reach only the endpoint it itself uses: it was sent to DeepSeek's own when the
// endpoint came from `DEEPSEEK_BASE_URL`.
test('its balance is asked only of the endpoint it uses, and not at all when that is not known', async () => {
  const home = join(directory.path, 'dsh');
  mkdirSync(join(home, 'profiles', 'acp'), { recursive: true });
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => { asked.push(new URL(url).host); return new Response('{}', { status: 404 }); }) as typeof fetch;
  try {
    const read = (environment: NodeJS.ProcessEnv) => deepSeekLimits({ DSH_HOME: home, DEEPSEEK_API_KEY: 'test', ...environment });
    await read({ DEEPSEEK_BASE_URL: 'https://from-env.example/v1' });
    writeFileSync(join(home, 'profiles', 'acp', 'cordis.patch.yml'), '- id: other\n  config:\n    baseURL: https://other.example/v1\n- id: "llm-deepseek"\n  config:\n    baseURL: https://profile.example/v1\n');
    await read({ DEEPSEEK_BASE_URL: 'https://from-env.example/v1' });
    writeFileSync(join(home, 'cordis.patch.yml'), '- id: llm-deepseek\n  config:\n    baseURL: https://home.example/v1\n');
    await read({});
    writeFileSync(join(home, 'cordis.patch.yml'), '- id: llm-deepseek\n  config:\n      baseURL: https://indented.example/v1  # 网关\n');
    await read({});
    writeFileSync(join(home, 'cordis.patch.yml'), '- { id: llm-deepseek, config: { baseURL: https://inline.example/v1 } }\n');
    await read({});
    writeFileSync(join(home, 'cordis.patch.yml'), '- insert:\n    - id: llm-deepseek\n      config:\n        baseURL: https://unread.example/v1\n');
    await read({});
    writeFileSync(join(home, 'cordis.patch.yml'), '- id: other\n  config: {truncated\n');
    await read({});
    rmSync(join(home, 'cordis.patch.yml'));
    mkdirSync(join(home, 'cordis.patch.yml'));
    await read({});
    assert.deepEqual(asked, ['from-env.example', 'profile.example', 'home.example', 'indented.example', 'inline.example']);
  } finally {
    globalThis.fetch = realFetch;
  }
});
