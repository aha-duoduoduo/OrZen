import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import type { Options, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { AgentEvent } from '../src/contracts/agents.ts';
import { ClaudeSession } from '../src/agents/claude/session.ts';
import { fakeClaude } from './fake-claude-query.ts';

const settle = () => new Promise(resolve => setTimeout(resolve, 20));
const message = (id: string, fromUser = false) => ({ messageId: id, text: 'zebra', attachments: [], context: [], fromUser });

async function open(claude: ReturnType<typeof fakeClaude>) {
  const home = mkdtempSync(join(tmpdir(), 'claude-steer-'));
  const events: AgentEvent[] = [];
  let options!: Options;
  const session = await ClaudeSession.open({
    conversationId: 'c1', nativeId: null, state: null, cwd: home, model: null, effort: null, permissionMode: null,
    instructions: null, mcpServers: [], attachmentDirectory: home
  }, event => events.push(event), {
    query: input => { options = input.options; return claude.make(input.prompt); }, claudePath: 'claude', progressSummaries: false,
    environment: async () => ({ CLAUDE_CONFIG_DIR: home }), log: () => {}
  });
  return { session, events, options, close: async () => { await session.close(); rmSync(home, { recursive: true, force: true }); } };
}

const call = (id: string, name: string, input: object = {}) => ({ type: 'assistant', parent_tool_use_id: null, message: { id: `a-${id}`, content: [{ type: 'tool_use', id, name, input }] } });
const result = (id: string) => ({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'quartz' }] } });
const textOf = (sent: SDKUserMessage | undefined) => JSON.stringify(sent?.message.content);

// 2026-12-12: 87 calls that ran or waited their turn were dropped by messages that came meanwhile, sent
// with priority "now"; 24 were told to the model as the user's refusal, and it stopped to wait for the
// user. 2026-12-08: one that came while a call was written dropped it without a word, three times over.
// Claude Code takes one sent with "next" once the calls have ended.
test('a message that joins while a tool call is written, runs or waits its turn lets it end, and goes in at once otherwise', async () => {
  const claude = fakeClaude();
  const { session, close } = await open(claude);
  try {
    await session.send(message('m1'));
    claude.stream({ type: 'message_start', message: { id: 'a1' } });
    claude.stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't1', name: 'mcp__orzen__conversation_send', input: {} } });
    await settle();
    await session.steer(message('m2'));
    claude.stream({ type: 'content_block_stop', index: 0 });
    claude.say(call('t1', 'mcp__orzen__conversation_send'));
    claude.say(call('t2', 'Read'));
    claude.say(result('t1'));
    await settle();
    await session.steer(message('m3', true));
    await settle();
    assert.deepEqual(claude.sent.map(sent => [sent.uuid, sent.priority, sent.origin?.kind]), [
      ['m1', undefined, undefined], ['m2', 'next', undefined], ['m3', 'next', 'human']
    ], 'while one is written; while one waits its turn');

    claude.say(result('t2'));
    claude.stream({ type: 'message_start', message: { id: 'a2' } });
    claude.stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    claude.stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'kiwi' } });
    await settle();
    await session.steer(message('m4'));
    await settle();
    assert.deepEqual([claude.sent.at(-1)?.uuid, claude.sent.at(-1)?.priority], ['m4', 'now'], 'while text is written');
  } finally {
    await close();
  }
});

test('a message does not wait without end for a long command, a question or another server\'s tool, and Claude is told why each ended', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const turns = async () => { for (let i = 0; i < 20; i += 1) await new Promise(resolve => setImmediate(resolve)); };
  const pass = async (seconds: number) => { for (let i = 0; i < seconds; i += 1) { mock.timers.tick(1_000); await turns(); } };
  const claude = fakeClaude();
  const { session, events, options, close } = await open(claude);
  try {
    await session.send(message('m1'));
    claude.say(call('bash1', 'Bash', { command: 'npm test' }));
    await turns();
    await pass(4);
    await session.steer(message('m2'));
    await pass(4);
    assert.deepEqual(claude.moved, [], 'a command about to end is left to');
    await pass(3);
    assert.deepEqual(claude.moved, ['bash1']);
    const hook = options.hooks!.PostToolUse![0]!.hooks[0]!;
    const response = { stdout: '', backgroundTaskId: 'b1', backgroundedByUser: true };
    const told = JSON.stringify(await hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'bash1', tool_input: {}, tool_response: response } as never, 'bash1', { signal: new AbortController().signal }));
    assert.match(told, /"stdout":"\[OrZen moved this command.*"backgroundedByUser":false/);
    claude.say(result('bash1'));
    claude.say({ type: 'command_lifecycle', state: 'started', command_uuid: 'm2' });

    // Another conversation's message leaves the user time to answer; the user's own does not wait.
    const asked = (id: string) => options.canUseTool!('AskUserQuestion', { questions: [] }, { signal: new AbortController().signal, toolUseID: id, requestId: `r-${id}` } as never);
    claude.say(call('ask1', 'AskUserQuestion'));
    const first = asked('ask1');
    await turns();
    await session.steer(message('m3'));
    await pass(60);
    assert.equal(events.some(event => event.type === 'requestCancelled'), false);
    await session.steer(message('m4', true));
    assert.match(JSON.stringify(await first), /"deny","message":"\[OrZen: not refused, and not answered/);
    assert.equal(events.some(event => event.type === 'requestCancelled'), true);
    claude.say(result('ask1'));
    for (const id of ['m3', 'm4']) claude.say({ type: 'command_lifecycle', state: 'started', command_uuid: id });

    claude.say(call('mcp1', 'mcp__other__wait'));
    await turns();
    await session.steer(message('m5'));
    await pass(119);
    assert.deepEqual(claude.dropped, []);
    await pass(2);
    const cut = claude.sent.at(-1);
    assert.deepEqual([claude.dropped, cut?.priority], [['m5'], 'now']);
    assert.notEqual(cut?.uuid, 'm5', 'Claude Code passes over a message whose ID it has had');
    assert.match(textOf(cut), /The user did not refuse them.*zebra/);
  } finally {
    mock.timers.reset();
    await close();
  }
});

// The record of it takes what was not read to the agent later (handoff.test.ts).
test('a message Claude never began on before the stop is taken out of its queue and said to be unread, whoever sent it', async () => {
  const claude = fakeClaude();
  const { session, events, close } = await open(claude);
  const read = () => events.flatMap(event => event.type === 'messageRead' ? [`${event.messageId} ${event.read}`] : []);
  try {
    await session.send(message('m1'));
    claude.say({ type: 'command_lifecycle', state: 'started', command_uuid: 'm1' });
    claude.say(call('mcp1', 'mcp__other__wait'));
    await settle();
    for (const id of ['m2', 'm3', 'm4']) await session.steer(message(id, id === 'm3'));
    claude.say({ type: 'command_lifecycle', state: 'started', command_uuid: 'm2' });
    await settle();
    await session.interrupt();
    for (const id of ['m3', 'm4']) claude.say({ type: 'command_lifecycle', state: 'cancelled', command_uuid: id });
    await settle();
    assert.deepEqual(claude.dropped, ['m3', 'm4'], 'or they would run by themselves');
    assert.deepEqual(read(), ['m2 false', 'm3 false', 'm4 false', 'm2 true']);
  } finally {
    await close();
  }
});

/// As Claude Code 2.1.345 says it (recorded 2026-12-12, made-up conversation): resumed after it was cut
/// off with a command in the background, it first takes the word that the command was stopped, as a run
/// with a result of its own. Taken for the turn's end, the turn's sender got "no answer", and the work
/// went on in a turn nobody waited for.
test('a resumed session\'s word that a command was stopped does not end the turn the message opened', async () => {
  const home = mkdtempSync(join(tmpdir(), 'claude-resumed-'));
  const claude = fakeClaude();
  const events: AgentEvent[] = [];
  const session = await ClaudeSession.open({
    conversationId: 'c1', nativeId: null, state: null, cwd: home, model: null, effort: null, permissionMode: null,
    instructions: null, mcpServers: [], attachmentDirectory: home
  }, event => events.push(event), {
    query: ({ prompt }) => claude.make(prompt), claudePath: 'claude', progressSummaries: false,
    environment: async () => ({ CLAUDE_CONFIG_DIR: home }), log: () => {}
  });
  const ended = () => events.filter(event => event.type === 'turnEnded' || event.type === 'turnStarted').map(event => event.type === 'turnEnded' ? event.status : event.type);
  const result = { type: 'result', subtype: 'success', is_error: false, usage: {}, modelUsage: {}, permission_denials: [] };
  try {
    await session.send({ messageId: 'm1', text: 'zebra', attachments: [], context: [] });
    claude.say({ type: 'command_lifecycle', state: 'queued', command_uuid: 'm1' });
    claude.say({ ...result, origin: { kind: 'task-notification' }, num_turns: 0, duration_api_ms: 0, result: '' });
    await settle();
    assert.deepEqual(ended(), []);
    claude.say({ type: 'command_lifecycle', state: 'started', command_uuid: 'm1' });
    claude.say({ type: 'assistant', parent_tool_use_id: null, user_message_uuids: ['m1'], message: { id: 'a1', model: 'x', content: [{ type: 'text', text: 'quartz' }] } });
    claude.say({ ...result, user_message_uuids: ['m1'], terminal_reason: 'completed', num_turns: 1, result: 'quartz' });
    await settle();
    assert.deepEqual(ended(), ['completed']);
    // One it begins by itself, as for a command that ended, still is one.
    claude.say({ type: 'assistant', parent_tool_use_id: null, message: { id: 'a2', model: 'x', content: [{ type: 'text', text: 'kiwi' }] } });
    claude.say({ ...result, origin: { kind: 'task-notification' }, terminal_reason: 'completed', num_turns: 1, result: 'kiwi' });
    await settle();
    assert.deepEqual(ended(), ['completed', 'turnStarted', 'completed']);
  } finally {
    await session.close();
    rmSync(home, { recursive: true, force: true });
  }
});
