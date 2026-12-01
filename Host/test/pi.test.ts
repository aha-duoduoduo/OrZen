import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { PiDriver } from '../src/agents/pi/driver.ts';
import { classify, PiEventMapper } from '../src/agents/pi/mapping.ts';
import type { Host } from '../src/app.ts';
import type { Question } from '../src/contracts/records.ts';
import { temporaryDirectory, testHost, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;
let host: Host;

/// An executable named like Pi that runs the stand-in, so the driver starts it as it would Pi.
function fakePi(): string {
  const path = join(directory.path, 'pi');
  writeFileSync(path, `#!/bin/sh\nexec node --disable-warning=ExperimentalWarning ${join(import.meta.dirname, 'fake-pi.ts')} "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

beforeEach(async () => {
  directory = temporaryDirectory();
  const driver = new PiDriver({ executablePath: fakePi(), environment: async () => process.env, log: () => undefined });
  host = await testHost(directory.path, [driver]);
});

afterEach(async () => {
  await host.close();
  directory.remove();
});

const send = (text: string, extra: Record<string, unknown> = {}) => host.service.send({
  requestId: crypto.randomUUID(), from: { kind: 'user' }, text,
  ...(extra.conversationId ? { conversationId: extra.conversationId as string } : { create: { agent: 'pi', kind: 'chat', permissionMode: (extra.permissionMode as string) ?? null } })
});
/// Waits as long as a busy machine takes: the checks are what the test is about, not how fast.
const LOADED_MS = 30_000;
const finished = (turnId: string) => waitFor(() => {
  const turn = host.store.turn(turnId);
  return turn && turn.status !== 'running' && turn.status !== 'queued' && turn;
}, LOADED_MS);

test('a Pi turn streams its answer, runs its tool and records usage by provider and model', async () => {
  const status = await new PiDriver({ executablePath: join(directory.path, 'pi'), environment: async () => process.env, log: () => undefined }).status();
  assert.deepEqual([status.available, status.version, status.models.map(model => model.id)], [true, '1.3.0-fake', ['deepseek/deepseek-flash', 'newapi/glm']]);
  // The levels Pi offers: without a map up to high, with one only those it maps.
  assert.deepEqual(status.models.map(model => model.efforts), [['off', 'minimal', 'low', 'medium', 'high'], ['low', 'high', 'max']]);
  // Pi's default, medium, where the model has it; the GLM without it thinks at high, as Pi settles it.
  assert.deepEqual(status.models.map(model => model.defaultEffort), ['medium', 'high']);
  assert.deepEqual(status.models.map(model => model.default ?? false), [true, false], '新会话用的模型');
  const another = await new PiDriver({ executablePath: join(directory.path, 'pi'), environment: async () => ({ ...process.env, ORZEN_PI_MODEL: 'newapi/glm' }), log: () => undefined }).status();
  assert.deepEqual(another.models.map(model => model.default ?? false), [false, true], 'Pi 的设置换了默认模型，不按排在第一个');
  // A model's own starting level in Pi's settings goes before their default.
  const folder = join(directory.path, 'pi-agent');
  mkdirSync(folder);
  writeFileSync(join(folder, 'settings.json'), JSON.stringify({ defaultThinkingLevel: 'low', modelThinkingLevels: { 'newapi/glm': 'max' } }));
  const levels = await new PiDriver({ executablePath: join(directory.path, 'pi'), environment: async () => ({ ...process.env, PI_CODING_AGENT_DIR: folder }), log: () => undefined }).status();
  assert.deepEqual(levels.models.map(model => model.defaultEffort), ['low', 'max']);
  const sent = await send('你好');
  const turn = await finished(sent.turnId);
  assert.equal(turn.status, 'completed');
  const items = host.store.recentItems(sent.conversationId, 10);
  assert.deepEqual(items.map(item => [item.kind, item.status]), [['user', 'completed'], ['reasoning', 'completed'], ['assistant', 'completed'], ['command', 'completed']]);
  assert.equal(items[2]?.data.text, '收到：你好');
  assert.equal(items[3]?.data.output, 'a.txt');
  assert.deepEqual(turn.usage, [{
    model: 'deepseek/deepseek-flash', inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 0, reasoningTokens: 5, costUSD: 0.001, requests: 1
  }]);
  await waitFor(() => host.store.conversation(sent.conversationId)?.context?.maxTokens === 128000);
  const thread = host.store.thread(turn.threadId!)!;
  const again = await send('第二轮', { conversationId: sent.conversationId });
  await finished(again.turnId);
  assert.equal(host.store.turn(again.turnId)?.threadId, thread.id);
  assert.deepEqual([turn.nativeTurnId, host.store.turn(again.turnId)?.nativeTurnId], ['entry-0', 'entry-1'], '每一轮记下自己的第一条用户消息');
});

test('a compaction within a turn shows on the conversation\'s context at once, not when the turn ends', async () => {
  const first = await send('你好');
  await finished(first.turnId);
  await waitFor(() => host.store.conversation(first.conversationId)?.context?.usedTokens === 1200, LOADED_MS);
  const long = await send('中途压缩', { conversationId: first.conversationId });
  // The stand-in works on until it is stopped: what it holds shows while the turn runs.
  await waitFor(() => host.store.conversation(first.conversationId)?.context?.usedTokens === 300, LOADED_MS);
  assert.equal(host.store.turn(long.turnId)?.status, 'running');
  await host.service.interrupt(first.conversationId, { kind: 'user' });
  await finished(long.turnId);
});

test('/reload runs the bridge\'s command alone, which Pi handles without a run, and says so', async () => {
  const sent = await send('/reload');
  assert.equal((await finished(sent.turnId)).status, 'completed');
  const items = host.store.recentItems(sent.conversationId, 10);
  assert.deepEqual(items.map(item => item.kind), ['user', 'notice'], '不作为消息交给模型');
  assert.match(String(items[1]?.data.text), /^已重新加载/);
  const commands = await new PiDriver({ executablePath: join(directory.path, 'pi'), environment: async () => process.env, log: () => undefined }).commands(directory.path);
  assert.ok(commands.some(command => command.name === 'reload'));
  assert.deepEqual(commands.filter(command => command.skill).map(command => command.name), ['skill:code-review', 'skill:sign-ios-development-app', 'skill:simplify']);
  // What an extension command tells the user is said in the conversation.
  const mcp = await send('/mcp', { conversationId: sent.conversationId });
  assert.equal((await finished(mcp.turnId)).status, 'completed');
  const notice = host.store.recentItems(sent.conversationId, 10).find(item => item.turnId === mcp.turnId && item.kind === 'notice');
  assert.deepEqual(notice?.data, { text: 'rea: connected, 229 tools (codemode)', level: 'info' });
});

test('an extension\'s footer status shows on the conversation while its session lasts', async () => {
  const sent = await send('你好');
  await finished(sent.turnId);
  const status = () => host.store.conversation(sent.conversationId)?.agentStatus;
  assert.deepEqual(status(), { jb: '⚡ jb · default' }, '会话开始时发出的也收到');
  await host.close();
  host = await testHost(directory.path, [new PiDriver({ executablePath: join(directory.path, 'pi'), environment: async () => process.env, log: () => undefined })]);
  assert.equal(status(), undefined, '会话结束，状态随之清除');
  await finished((await send('再来', { conversationId: sent.conversationId })).turnId);
  assert.deepEqual(status(), { jb: '⚡ jb · default' }, '续接的进程重新说出');
  await finished((await send('/jb', { conversationId: sent.conversationId })).turnId);
  assert.equal(status(), undefined, '清除后不留空的记录');
});

test('in the ask mode a tool waits for approval, and a provider failure is classified', async () => {
  const sent = await send('改文件', { permissionMode: 'ask' });
  const request = await waitFor(() => host.store.pendingRequests(sent.conversationId)[0]);
  assert.deepEqual([request.data.action, request.data.tool], ['command', 'bash']);
  host.service.respond(request.id, { decision: 'allow' }, { kind: 'user' });
  assert.equal((await finished(sent.turnId)).status, 'completed');
  const failed = await send('fail please', { conversationId: sent.conversationId });
  const request2 = await waitFor(() => host.store.pendingRequests(sent.conversationId)[0]);
  host.service.respond(request2.id, { decision: 'deny' }, { kind: 'user' });
  const turn = await finished(failed.turnId);
  assert.equal(turn.status, 'failed');
  assert.equal(turn.failure?.class, 'usage_limit');
  assert.equal(classify('fetch failed: ECONNRESET').class, 'transport');
});

test('the question tool asks with the question card and gets the answers by the question\'s words', async () => {
  const sent = await send('提问');
  const request = await waitFor(() => host.store.pendingRequests(sent.conversationId)[0]);
  assert.equal(request.data.request, 'question');
  const questions = request.data.questions as Question[];
  assert.deepEqual(questions.map(question => [question.id, question.options.length]), [['q1', 4], ['q2', 4]]);
  assert.equal(questions[1]!.question, '用哪种数据库？');
  // The first answered in one's own words, the second by a choice.
  host.service.respond(request.id, { answers: { q1: ['一个记日记的 App'], q2: ['SQLite'] } }, { kind: 'user' });
  assert.equal((await finished(sent.turnId)).status, 'completed');
  const call = host.store.recentItems(sent.conversationId, 10).find(item => item.data.tool === 'AskUserQuestion');
  assert.equal(call?.data.output, JSON.stringify({ answers: { [questions[0]!.question]: '一个记日记的 App', '用哪种数据库？': 'SQLite' } }));
});

test('a permission declined with words gets the words to Pi as the next message, as Pi takes no reason with a denial', async () => {
  const sent = await send('请求授权：运行 ls');
  const request = await waitFor(() => host.store.pendingRequests(sent.conversationId)[0]);
  host.service.respond(request.id, { decision: 'deny', message: '别跑 ls，看看 README' }, { kind: 'user' });
  const told = await waitFor(() => host.store.recentItems(sent.conversationId, 20).find(item => item.kind === 'user' && item.data.text === '别跑 ls，看看 README'));
  assert.ok(told, 'the words came as a message, into the turn while it runs');
});

test('compaction shows while Pi runs it, and ends as it went', () => {
  const mapper = new PiEventMapper('p');
  const [started] = mapper.map({ type: 'compaction_start', reason: 'threshold' });
  assert.deepEqual(started, { type: 'item', nativeId: 'p:compaction:0', kind: 'compaction', status: 'running', data: { trigger: 'auto' } });
  const [stopped] = mapper.map({ type: 'compaction_end', reason: 'threshold', aborted: true, willRetry: false });
  assert.deepEqual([stopped?.type === 'item' && stopped.nativeId, stopped?.type === 'item' && stopped.status], ['p:compaction:0', 'interrupted']);
});
