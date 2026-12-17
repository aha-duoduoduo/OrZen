import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeMessageMapper } from '../src/agents/claude/mapping.ts';
import { turnEnd, type ResultContext } from '../src/agents/claude/turn-end.ts';
import { refusedWhenBypassed } from '../src/agents/claude/permissions.ts';
import { defaultEfforts, describe } from '../src/agents/claude/driver.ts';

const message = (value: unknown) => value as SDKMessage;
const stream = (event: unknown) => message({ type: 'stream_event', event, parent_tool_use_id: null, uuid: 'u', session_id: 's' });

test('streamed blocks and the complete message that follows name the same items', () => {
  const mapper = new ClaudeMessageMapper();
  const streamed = [
    stream({ type: 'message_start', message: { id: 'msg_1' } }),
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }),
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '想' } }),
    stream({ type: 'content_block_start', index: 1, content_block: { type: 'text' } }),
    stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '你好' } }),
    stream({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash' } })
  ].flatMap(value => mapper.map(value));
  assert.deepEqual(streamed.filter(event => event.type === 'delta').map(event => event.type === 'delta' && event.nativeId), [
    'msg_1:reasoning:0', 'msg_1:assistant:0'
  ]);
  // Claude Code reports each block of one API message as its own SDK message.
  const completed = [
    message({ type: 'assistant', uuid: 'a1', parent_tool_use_id: null, message: { id: 'msg_1', model: 'claude-x', content: [{ type: 'text', text: '你好' }] } }),
    message({ type: 'assistant', uuid: 'a2', parent_tool_use_id: null, message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] } })
  ].flatMap(value => mapper.map(value));
  assert.deepEqual(completed.map(event => event.type === 'item' && [event.nativeId, event.kind, event.data.model ?? event.data.command]), [
    ['msg_1:assistant:0', 'assistant', 'claude-x'],
    ['toolu_1', 'command', 'ls']
  ]);
  assert.equal(mapper.lastEntryId, 'a2');
  const [result] = mapper.map(message({
    type: 'user', uuid: 'u1', parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: [{ type: 'text', text: 'boom' }] }] }
  }));
  assert.deepEqual(result, { type: 'item', nativeId: 'toolu_1', kind: 'command', status: 'failed', data: { output: 'boom' } });
  assert.equal(mapper.lastEntryId, 'u1', '以工具结果结尾的一轮（例如被停止），最后一条记录是工具结果');
});

test("with permissions bypassed, Claude Code's rm checks are refused with their reason instead of asked", () => {
  const rm = { toolUseID: 'toolu_4', decisionReason: 'Dangerous rm operation on possibly-empty variable path: $S/*.png in `rm -f $S/*.png`' };
  const refused = refusedWhenBypassed('bypassPermissions', rm);
  assert.ok(refused?.behavior === 'deny' && refused.message.startsWith(rm.decisionReason));
  assert.equal(refusedWhenBypassed('default', rm), null);
  assert.equal(refusedWhenBypassed('bypassPermissions', { ...rm, matchedAskRule: { source: 'userSettings', toolName: 'Bash' } }), null);
  assert.equal(refusedWhenBypassed('bypassPermissions', { toolUseID: 'toolu_5', decisionReason: 'Claude requested permissions to edit .git/config' }), null);
});

test('an API error Claude Code writes as a message is the failure, not an answer', () => {
  const mapper = new ClaudeMessageMapper();
  mapper.beginTurn();
  const events = mapper.map(message({
    type: 'assistant', parent_tool_use_id: null, uuid: 'a1', session_id: 's', error: 'model_not_found',
    message: { id: 'm1', model: '<synthetic>', content: [{ type: 'text', text: '模型 x 不存在' }] }
  }));
  assert.deepEqual(events, []);
  assert.equal(mapper.lastErrorText, '模型 x 不存在');
  const ended = turnEnd(result({ subtype: 'success', is_error: true, terminal_reason: 'api_error', result: '' }),
    context({ assistantError: mapper.lastError, assistantErrorText: mapper.lastErrorText }));
  assert.equal(ended?.failure?.message, '模型 x 不存在');
  assert.equal(ended?.failure?.class, 'model');
});

test('a subagent sent to the background goes on running until it reports', () => {
  const mapper = new ClaudeMessageMapper();
  const launch = (id: string, parent: string | null = null) => mapper.map(message({
    type: 'assistant', uuid: `a-${id}`, parent_tool_use_id: parent,
    message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name: 'Agent', input: { description: '跑测试', prompt: '跑一遍测试' } }] }
  }));
  const launched = (id: string, structured?: unknown) => mapper.map(message({
    type: 'user', uuid: `u-${id}`, parent_tool_use_id: null, tool_use_result: structured,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: 'Async agent launched successfully. (This tool result is internal metadata.)\nagentId: a98f' }] }] }
  }));
  launch('toolu_a');
  launch('toolu_b');
  launch('toolu_inner', 'toolu_a');
  assert.deepEqual([...mapper.calls.keys()], ['toolu_a', 'toolu_b']);
  assert.deepEqual(launched('toolu_a', { isAsync: true, status: 'async_launched', agentId: 'a98f' }), [
    { type: 'item', nativeId: 'toolu_a', kind: 'subagent', status: 'running', data: { background: true } }
  ]);
  assert.deepEqual([...mapper.calls.keys()], ['toolu_b']);
  const notice = { type: 'system', subtype: 'task_notification', task_id: 'a98f', tool_use_id: 'toolu_a', status: 'completed', output_file: '', uuid: 'n', session_id: 's' };
  assert.deepEqual(mapper.map(message({ ...notice, summary: '测试全部通过', usage: { total_tokens: 16608, tool_uses: 4, duration_ms: 12304 } })), [{
    type: 'item', nativeId: 'toolu_a', kind: 'subagent', status: 'completed',
    data: { output: '测试全部通过', subagentTokens: 16608, toolUses: 4, durationMs: 12304 }
  }]);
  assert.deepEqual(launched('toolu_b'), [{ type: 'item', nativeId: 'toolu_b', kind: 'subagent', status: 'running', data: { background: true } }], '只有文字的回答也认得出');
  assert.deepEqual(mapper.map(message({ ...notice, tool_use_id: 'toolu_bash', summary: '' })), []);
  const progress = (id: string) => mapper.map(message({
    type: 'system', subtype: 'task_progress', task_id: 't', tool_use_id: id, description: '跑测试', summary: '正在跑单元测试',
    usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 }, uuid: 'p', session_id: 's'
  }));
  assert.deepEqual(progress('toolu_b'), [{ type: 'item', nativeId: 'toolu_b', kind: 'subagent', status: 'running', data: { progress: '正在跑单元测试' } }]);
  assert.deepEqual(progress('toolu_a'), []);
});

// What Claude Code 2.1.318 sends for a command moved to the background while it ran (Ctrl+B, or
// `backgroundTasks` when a message comes): its call answers at once, it reports when it ends.
test('a command moved to the background while it ran goes on running until it reports', () => {
  const mapper = new ClaudeMessageMapper();
  mapper.map(message({
    type: 'assistant', uuid: 'a', parent_tool_use_id: null,
    message: { id: 'msg', content: [{ type: 'tool_use', id: 'toolu_test', name: 'Bash', input: { command: 'npm test' } }] }
  }));
  assert.equal(mapper.calls.get('toolu_test')?.kind, 'command', '在前台运行的命令');
  const answered = mapper.map(message({
    type: 'user', uuid: 'u', parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_test', content: 'Command was manually backgrounded by user with ID: bo7v45abm. Output is being written to: /tmp/x.output' }] }
  }));
  assert.equal(mapper.calls.has('toolu_test'), false);
  assert.deepEqual(answered.map(event => [event.type === 'item' && event.status, event.type === 'item' && event.data.background]), [['running', true]]);
  const ended = mapper.map(message({
    type: 'system', subtype: 'task_notification', task_id: 'bo7v45abm', tool_use_id: 'toolu_test', status: 'completed',
    summary: 'Background command "npm test" completed (exit code 0)', output_file: '/tmp/x.output', uuid: 'n', session_id: 's'
  }));
  assert.deepEqual(ended, [{ type: 'item', nativeId: 'toolu_test', kind: 'command', status: 'completed', data: { output: 'Background command "npm test" completed (exit code 0)' } }]);
});

const result = (fields: Record<string, unknown>) => ({
  type: 'result', subtype: 'success', is_error: false, duration_ms: 1200, total_cost_usd: 0.01,
  usage: {}, modelUsage: {}, errors: [], terminal_reason: 'completed', ...fields
}) as unknown as SDKResultMessage;
const context = (fields: Partial<ResultContext> = {}): ResultContext =>
  ({ interrupted: false, steered: false, assistantError: null, usageLimit: null, ...fields });

test('the aborted segment before a steering message does not end the turn, but a stop does', () => {
  const aborted = result({ terminal_reason: 'aborted_streaming' });
  assert.equal(turnEnd(aborted, context({ steered: true })), null);
  assert.equal(turnEnd(aborted, context({ steered: true, interrupted: true }))?.status, 'interrupted');
  assert.equal(turnEnd(aborted, context())?.status, 'interrupted');
});

test('a blocked plan limit is remembered with its reset time until the API allows requests again', () => {
  const mapper = new ClaudeMessageMapper();
  const limit = (info: Record<string, unknown>) => mapper.map(message({ type: 'rate_limit_event', rate_limit_info: info, uuid: 'u', session_id: 's' }));
  limit({ status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1_800_000_000 });
  assert.deepEqual(mapper.usageLimit(), { resetAt: new Date(1_800_000_000_000).toISOString() });
  limit({ status: 'allowed', rateLimitType: 'five_hour' });
  assert.equal(mapper.usageLimit(), null);
  limit({ status: 'rejected', rateLimitType: 'seven_day', resetsAt: 1_800_000_000, overageStatus: 'allowed' });
  assert.equal(mapper.usageLimit(), null);
});

// 2026-12-11: a team account's extra usage grew about every half hour with nobody using Fable: to
// read each model's default effort the Host switched its idle Claude Code to every model in turn,
// every five minutes, and switching to one that needs usage credits (Fable 5, Fable 5.1) sends a
// request to the model (Claude Code 2.1.345's debug log: a side query to /v1/messages), billed as
// extra usage: 782 requests each. The defaults are read from the settings alone.
test('default efforts come from Claude Code\'s settings, never from switching models', async () => {
  // As Claude Code 2.1.345 answered initialize and get_settings (2026-12-11), cut short.
  const models = [
    { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: '', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'claude-fable-5-1', resolvedModel: 'claude-fable-5-1', displayName: 'Fable 5.1', description: '', overflow: true, supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'claude-fable-5', resolvedModel: 'claude-fable-5', displayName: 'Fable 5', description: '', overflow: true, supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', displayName: 'Haiku 4.5', description: '', overflow: true }
  ];
  const settings = {
    effective: { model: 'opus[1m]', modelSettings: { 'claude-fable-5': { effortLevel: 'max' } } },
    applied: { model: 'claude-opus-5-5', effort: 'xhigh' }
  };
  const switched: unknown[] = [];
  const query = {
    initializationResult: async () => ({ models, commands: [] }) as never,
    setModel: async (model?: string) => { switched.push(model); },
    getSettings: async () => settings
  };
  const { init, efforts } = await defaultEfforts(query);
  assert.deepEqual(switched, [], 'no model is switched to');
  assert.deepEqual(describe(init, efforts).models.map(model => [model.id, model.defaultEffort ?? null]), [
    ['default', 'xhigh'], ['sonnet', null], ['claude-fable-5-1', null], ['claude-fable-5', 'max'], ['claude-haiku-4-5-20251001', null]
  ]);

  const everywhere = { ...settings, effective: { ...settings.effective, effortLevel: 'medium' } };
  const withEverywhere = { ...query, getSettings: async () => everywhere };
  const all = await defaultEfforts(withEverywhere);
  assert.deepEqual([...all.efforts], [['default', 'xhigh'], ['sonnet', 'medium'], ['claude-fable-5-1', 'medium'], ['claude-fable-5', 'max']]);
});
