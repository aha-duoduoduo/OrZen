import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { HistoryEntry } from '../src/contracts/agents.ts';
import { appendToRecord, lastCompactionSummary as claudeSummary, summaryBody } from '../src/agents/claude/replay.ts';
import { projectFolder } from '../src/agents/claude/session-files.ts';
import { codexContextLimit, codexItems } from '../src/agents/codex/replay.ts';
import { appendToSession, forkPoint, lastCompactionSummary as piSummary, piContextLimit } from '../src/agents/pi/replay.ts';
import { sessionFolder } from '../src/agents/pi/sessions.ts';
import { temporaryDirectory } from './helpers.ts';

// How each agent's own records take history written into them, and where each compacts. What the
// handoff extension writes, and when, is in handoff.test.ts.

let directory: ReturnType<typeof temporaryDirectory>;

beforeEach(() => {
  directory = temporaryDirectory();
});

afterEach(() => {
  directory.remove();
});

test('Pi compacts by its window less the reserve, a model\'s own first and the project over the user', () => {
  const windows = (id: string | null) => ({ 'a/big': 1_000_000, 'a/small': 64_000 } as Record<string, number>)[id ?? ''];
  assert.deepEqual(piContextLimit({}, {}, 'a/big', windows), { window: 1_000_000, compactAt: 983_616 });
  assert.deepEqual(piContextLimit({}, {}, 'a/none', windows), { window: 128_000, compactAt: 111_616 }, '没写上下文的模型 Pi 按 128000 算');
  const user = { defaultProvider: 'a', defaultModel: 'small', compaction: { reserveTokens: 20_000, modelOverrides: { 'a/big': { reserveTokens: 400_000 } } } };
  assert.equal(piContextLimit(user, {}, 'a/big', windows).compactAt, 600_000, '按模型设置的阈值');
  assert.equal(piContextLimit(user, {}, null, windows).compactAt, 44_000, '没指定模型时用默认模型');
  assert.equal(piContextLimit(user, { compaction: { reserveTokens: 10_000 } }, 'a/small', windows).compactAt, 54_000, '项目的设置优先');
  assert.equal(piContextLimit(user, { compaction: { modelOverrides: { 'a/big': { reserveTokens: 100_000 } } } }, 'a/big', windows).compactAt, 900_000);
  assert.equal(piContextLimit(user, { compaction: { modelOverrides: { 'a/big': { keepRecentTokens: 5_000 } as { reserveTokens?: number } } } }, 'a/big', windows).compactAt, 600_000, '项目只改了别的项，按模型的阈值还在');
  assert.equal(piContextLimit({ compaction: { enabled: false } }, {}, 'a/big', windows).compactAt, null);
});

test('Codex limits come from its config first, then its catalog', () => {
  const cached = { slug: 'm', context_window: 500_000, effective_context_window_percent: 95, auto_compact_token_limit: null };
  // 90% of the whole window, not of the share it reports; a setting is held below that.
  assert.deepEqual(codexContextLimit({}, cached), { window: 475_000, compactAt: 450_000 });
  assert.deepEqual(codexContextLimit({ model_auto_compact_token_limit: 480_000 }, cached), { window: 475_000, compactAt: 450_000 });
  assert.deepEqual(codexContextLimit({ model_auto_compact_token_limit: 200_000 }, cached), { window: 475_000, compactAt: 200_000 });
  assert.deepEqual(codexContextLimit({ model_context_window: 100_000 }, cached), { window: 100_000, compactAt: 90_000 });
  assert.deepEqual(codexContextLimit({}, { ...cached, auto_compact_token_limit: 300_000 }), { window: 475_000, compactAt: 300_000 });
  assert.equal(codexContextLimit({}, undefined), null);
});

const STEPS: HistoryEntry[] = [
  { type: 'user', text: '<conversation-note>\n说明\n</conversation-note>' },
  { type: 'user', text: '用户的话' },
  { type: 'tool', id: 'a-b.c', kind: 'command', name: 'exec', input: { command: 'echo hi' }, output: 'hi' },
  { type: 'tool', id: 'd', kind: 'other', name: 'mcp:read file', input: 'plain', output: '', failed: true },
  { type: 'assistant', text: '回答' }
];

test('Codex takes history as Responses items', () => {
  const items = codexItems(STEPS);
  assert.deepEqual(items[1], { type: 'message', role: 'user', content: [{ type: 'input_text', text: '用户的话' }] });
  assert.deepEqual(items[2], { type: 'function_call', name: 'shell', call_id: 'call_a-b_c', arguments: '{"command":"echo hi"}' });
  assert.deepEqual(items[3], { type: 'function_call_output', call_id: 'call_a-b_c', output: 'hi' });
  assert.equal(items[4]!.name, 'mcp_read_file');
  assert.equal(items[5]!.output, '(failed, no output)');
  assert.deepEqual(items.at(-1), { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '回答' }] });
});

test('Claude Code gets history as a chain from the record\'s last message, or a new record', async () => {
  const cwd = directory.path;
  const home = join(directory.path, 'claude-home');
  const id = await appendToRecord(home, null, cwd, STEPS);
  const file = join(projectFolder(home, await realpathOf(cwd)), `${id}.jsonl`);
  const lines = readLines(file);
  assert.equal(lines[0].parentUuid, null);
  for (let index = 1; index < lines.length; index += 1) assert.equal(lines[index].parentUuid, lines[index - 1].uuid, '一条接一条');
  const use = lines[2].message.content[0];
  assert.deepEqual([use.type, use.id, use.name, use.input], ['tool_use', 'toolu_a-b_c', 'Bash', { command: 'echo hi' }]);
  assert.equal(lines[2].message.stop_reason, 'tool_use');
  assert.deepEqual(lines[3].message.content[0], { type: 'tool_result', tool_use_id: 'toolu_a-b_c', content: 'hi' });
  assert.deepEqual(lines[4].message.content[0].input, { input: 'plain' });
  assert.equal(lines[5].message.content[0].is_error, true);

  writeFileSync(file, `${readFileSync(file, 'utf8')}{"type":"system","uuid":"turn-end","parentUuid":"${lines.at(-1).uuid}"}\n{"type":"user","uuid":"side","isSidechain":true}\n{"type":"cost-state","modelUsage":{}}\n`);
  assert.equal(await appendToRecord(home, id, cwd, [{ type: 'assistant', text: '之后' }]), id);
  const after = readLines(file).at(-1);
  assert.equal(after.parentUuid, 'turn-end', '接在主线最后一条之后，包括系统条目，不接子代理');
  await assert.rejects(appendToRecord(home, crypto.randomUUID(), cwd, STEPS), /找不到/);
});

test('a Claude Code summary leaves what it tells itself behind', async () => {
  const wrapped = [
    'This session is being continued from a previous conversation that ran out of context.', '', '<system-reminder>x</system-reminder>',
    'Summary:', '1. Primary Request: 做一件事', '', 'If you need specific details from before compaction, read the full transcript at: /a/b.jsonl',
    'Continue the conversation from where it left off without asking the user any further questions.', '',
    'The messages after this summary are the most recent messages.'
  ].join('\n');
  assert.equal(summaryBody(wrapped), '1. Primary Request: 做一件事');
  assert.equal(summaryBody('没有固定的话'), '没有固定的话');
  const home = join(directory.path, 'home');
  const folder = join(home, 'projects', 'p');
  mkdirSync(folder, { recursive: true });
  const id = crypto.randomUUID();
  const entry = (text: string) => JSON.stringify({ type: 'user', isCompactSummary: true, message: { role: 'user', content: text } });
  writeFileSync(join(folder, `${id}.jsonl`), `${entry('Summary:\n旧的')}\n${entry('Summary:\n新的')}\n`);
  assert.equal(await claudeSummary(home, id), '新的');
  assert.equal(await claudeSummary(home, crypto.randomUUID()), null);
});

test('Pi gets history in its session file, stays on its model, and a fork goes back before what was written', async () => {
  const sessions = join(directory.path, 'pi-sessions');
  const cwd = directory.path;
  const id = await appendToSession(sessions, null, cwd, STEPS);
  const folder = sessionFolder(sessions, await realpathOf(cwd));
  const file = join(folder, readdirSync(folder)[0]!);
  const lines = readLines(file);
  assert.deepEqual([lines[0].type, lines[0].version, lines[0].id], ['session', 3, id]);
  assert.equal(lines[1].parentId, null);
  assert.equal(lines[2].parentId, lines[1].id);
  const call = lines[3].message;
  assert.deepEqual([call.role, call.stopReason, call.content[0].name, call.content[0].arguments], ['assistant', 'toolUse', 'bash', { command: 'echo hi' }]);
  assert.deepEqual([lines[4].message.role, lines[4].message.toolCallId, lines[4].message.isError], ['toolResult', call.content[0].id, false]);
  assert.ok(!lines.some(line => line.type === 'model_change'));

  writeFileSync(file, `${readFileSync(file, 'utf8')}${JSON.stringify({ type: 'message', id: 'own1', parentId: lines.at(-1).id, message: { role: 'user', content: '自己的一轮' } })}\n${JSON.stringify({ type: 'message', id: 'own2', parentId: 'own1', message: { role: 'assistant', provider: 'newapi', model: 'glm' } })}\n`);
  await appendToSession(sessions, id, cwd, [{ type: 'user', text: '<conversation-note>\n又一次\n</conversation-note>' }, { type: 'assistant', text: '别人的' }]);
  const more = readLines(file);
  assert.deepEqual([more.at(-1).type, more.at(-1).provider, more.at(-1).modelId], ['model_change', 'newapi', 'glm'], '不被写入的内容换掉模型');
  const written = more.at(-3).id;
  const dropped = { type: 'message', id: 'own3', parentId: more.at(-1).id, message: { role: 'user', content: '被回退的一轮' } };
  writeFileSync(file, `${readFileSync(file, 'utf8')}${JSON.stringify(dropped)}\n`);
  assert.equal(await forkPoint(sessions, id, 'own3'), written, '分支点退到写入之前');
  assert.equal(await forkPoint(sessions, id, 'own2'), 'own2');
  assert.equal(await forkPoint(sessions, id, 'none'), 'none');

  assert.equal(await piSummary(sessions, id), null);
  writeFileSync(file, `${readFileSync(file, 'utf8')}${JSON.stringify({ type: 'compaction', id: 'c1', summary: '## Goal\n做事' })}\n`);
  assert.equal(await piSummary(sessions, id), '## Goal\n做事');
});

function readLines(file: string): any[] {
  return readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

async function realpathOf(path: string): Promise<string> {
  return (await import('node:fs/promises')).realpath(path);
}
