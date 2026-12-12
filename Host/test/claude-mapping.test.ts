import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelUsage, SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeMessageMapper, subagentReport } from '../src/agents/claude/mapping.ts';
import { turnEnd, turnUsage, type ResultContext } from '../src/agents/claude/turn-end.ts';
import { describeRequest, permissionResult, refusedWhenBypassed } from '../src/agents/claude/permissions.ts';
import { defaultEfforts, describe } from '../src/agents/claude/driver.ts';
import { classifyTool } from '../src/agents/tools.ts';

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

test('a file being written is named as soon as its path is whole, long before its text ends', () => {
  const mapper = new ClaudeMessageMapper();
  const piece = (partial_json: string) => stream({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json } });
  const events = (values: SDKMessage[]) => values.flatMap(value => mapper.map(value));
  const path = (list: ReturnType<typeof events>) => list.map(event => event.type === 'item' && (event.data.changes as { path: string }[])[0]?.path);
  assert.deepEqual(path(events([
    stream({ type: 'message_start', message: { id: 'msg_1' } }),
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_w', name: 'Write', input: {} } })
  ])), [undefined], 'the step starts before anything of its input');
  assert.deepEqual(events([piece('{"file_'), piece('path": "/tmp/团队协')]), [], 'not while the path is still coming');
  assert.deepEqual(path(events([piece('作.md"')])), ['/tmp/团队协作.md'], 'the path, once its quote closes');
  assert.deepEqual(events([piece(', "conte')]), [], 'once only');
  const text = Array.from({ length: 300 }, (_, line) => `第 ${line} 行\\n`).join('');
  assert.deepEqual(events([piece('nt": "'), piece(text.slice(0, 2000)), piece(text.slice(2000))]), [], 'the long text is not read piece by piece');
  // A command's description, after the command, and an edit's strings: each as it closes.
  const edit = events([
    stream({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_e', name: 'Edit', input: {} } }),
    stream({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"file_path":"/a.swift","old_string":"x","new_string":"y"' } })
  ]);
  assert.deepEqual(edit.map(event => event.type === 'item' && event.data.input), [{}, { file_path: '/a.swift', old_string: 'x', new_string: 'y' }]);
});

test('tools are named by what they do, keeping the original name and input', () => {
  assert.equal(classifyTool('Read', { file_path: '/a.ts' }).data.path, '/a.ts');
  assert.equal(classifyTool('Grep', { pattern: 'x' }).kind, 'search');
  assert.deepEqual(classifyTool('Edit', { file_path: '/a.ts' }).data.changes, [{ path: '/a.ts', kind: 'update' }]);
  assert.equal(classifyTool('WebFetch', { url: 'https://x' }).kind, 'web');
  assert.equal(classifyTool('Task', { description: '查资料', prompt: 'p' }).kind, 'subagent');
  assert.deepEqual(classifyTool('TodoWrite', { todos: [{ content: '写测试', status: 'in_progress' }] }).data.entries, [{ text: '写测试', status: 'in_progress' }]);
  assert.deepEqual(classifyTool('mcp__orzen__remember', { note: 'n' }), {
    kind: 'tool', data: { tool: 'mcp__orzen__remember', input: { note: 'n' }, server: 'orzen', name: 'remember' }
  });
  const permission = describeRequest('Write', { file_path: '/a.ts' }, { toolUseID: 'toolu_9', suggestions: [] });
  assert.equal(permission.request === 'permission' && permission.action, 'file_change');
});

test('allowing for the conversation names the commands it covers and lasts for the session only', () => {
  const suggestions = [{
    type: 'addRules' as const, behavior: 'allow' as const, destination: 'localSettings' as const,
    rules: [{ toolName: 'Bash', ruleContent: 'mkdir:*' }, { toolName: 'Bash', ruleContent: 'touch:*' }]
  }];
  const context = { toolUseID: 'toolu_3', suggestions };
  const request = describeRequest('Bash', { command: 'mkdir -p b && touch b/x' }, context);
  assert.deepEqual(request.request === 'permission' && request.sessionRules, ['mkdir', 'touch']);
  const result = permissionResult(request, { command: 'mkdir -p b && touch b/x' }, context, { decision: 'allowForSession' });
  assert.deepEqual(result.behavior === 'allow' && result.updatedPermissions?.map(update => 'destination' in update && update.destination), ['session']);
});

test('an approved plan goes on in the mode chosen with it, and a typed reply declines with what to do instead', () => {
  const plan = describeRequest('ExitPlanMode', { plan: '先读再改' }, { toolUseID: 'toolu_1' });
  assert.deepEqual(permissionResult(plan, { plan: '先读再改' }, { toolUseID: 'toolu_1' }, { decision: 'allow', permissionMode: 'acceptEdits' }), {
    behavior: 'allow', updatedInput: { plan: '先读再改' },
    updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]
  });
  assert.deepEqual(permissionResult(plan, {}, { toolUseID: 'toolu_1' }, { decision: 'deny', message: '第二步换个做法' }),
    { behavior: 'deny', message: '第二步换个做法' });
  const question = describeRequest('AskUserQuestion', { questions: [{ question: '用哪个？', options: [] }] }, { toolUseID: 'toolu_2' });
  assert.deepEqual(permissionResult(question, {}, { toolUseID: 'toolu_2' }, { decision: 'deny', message: '都不用' }),
    { behavior: 'deny', message: '都不用' });
});

test("with permissions bypassed, Claude Code's rm checks are refused with their reason instead of asked", () => {
  const rm = { toolUseID: 'toolu_4', decisionReason: 'Dangerous rm operation on possibly-empty variable path: $S/*.png in `rm -f $S/*.png`' };
  const refused = refusedWhenBypassed('bypassPermissions', rm);
  assert.ok(refused?.behavior === 'deny' && refused.message.startsWith(rm.decisionReason));
  assert.equal(refusedWhenBypassed('default', rm), null);
  // The user's own ask rule, or another of Claude Code's checks, still asks.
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

test("a subagent's report comes without the frame Claude Code puts around it for the model", () => {
  const text = '[Subagent hand-back] The text below is the final report of a subagent. The report follows:\n  第一行\n  \n  第二行\n'
    + "agentId: a123 (use SendMessage with to: 'a123')\n<usage>subagent_tokens: 20434\ntool_uses: 2\nduration_ms: 5124</usage>";
  assert.deepEqual(subagentReport(text), {
    output: '第一行\n\n第二行', nativeAgentId: 'a123', subagentTokens: 20434, toolUses: 2, durationMs: 5124
  });
  assert.equal(subagentReport('普通的结果'), null);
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
  // A subagent's own subagent is one of its steps; the turn does not wait on it.
  launch('toolu_inner', 'toolu_a');
  assert.deepEqual([...mapper.calls.keys()], ['toolu_a', 'toolu_b']);
  // What Claude Code answers once a subagent moves to the background, as in a real run.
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
  // A notice about work the mapping did not see go to the background changes nothing.
  assert.deepEqual(mapper.map(message({ ...notice, tool_use_id: 'toolu_bash', summary: '' })), []);
  // What a subagent is doing is kept while it works; a line that comes after its report changes nothing.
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

// What Claude Code 2.1.318 sends when a background subagent that finished is sent a message
// (SendMessage): the run starts and ends under the message's call, its steps come under the first.
test('a subagent sent a message after it finished works again under the call that started it', () => {
  const task = (subtype: string, toolUseId: string, fields: Record<string, unknown> = {}) => message({
    type: 'system', subtype, task_id: 'a553', tool_use_id: toolUseId, task_type: 'local_agent', uuid: 'x', session_id: 's', ...fields
  });
  const call = (id: string, name: string) => message({
    type: 'assistant', uuid: `a-${id}`, parent_tool_use_id: null, message: { id: `msg-${id}`, content: [{ type: 'tool_use', id, name, input: {} }] }
  });
  const mapper = new ClaudeMessageMapper();
  mapper.map(call('toolu_agent', 'Agent'));
  assert.deepEqual(mapper.map(task('task_started', 'toolu_agent', { is_backgrounded: true })), []);
  mapper.map(message({
    type: 'user', uuid: 'u', parent_tool_use_id: null, tool_use_result: { isAsync: true, status: 'async_launched', agentId: 'a553' },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_agent', content: [{ type: 'text', text: 'Async agent launched successfully.' }] }] }
  }));
  assert.equal(mapper.map(task('task_notification', 'toolu_agent', { status: 'completed', summary: '一' }))[0]?.type, 'item');

  mapper.map(call('toolu_send', 'SendMessage'));
  assert.deepEqual(mapper.map(task('task_started', 'toolu_send', { is_backgrounded: true })), [
    { type: 'item', nativeId: 'toolu_agent', kind: 'subagent', status: 'running', data: { background: true, progress: null } }
  ]);
  assert.deepEqual(mapper.map(task('task_progress', 'toolu_send', { summary: '在写第二版' })), [
    { type: 'item', nativeId: 'toolu_agent', kind: 'subagent', status: 'running', data: { progress: '在写第二版' } }
  ]);
  assert.deepEqual(mapper.map(task('task_notification', 'toolu_send', { status: 'completed', summary: '二' })), [
    { type: 'item', nativeId: 'toolu_agent', kind: 'subagent', status: 'completed', data: { output: '二' } }
  ]);

  // Started before this process: the call is read from beside the session's record.
  const restarted = new ClaudeMessageMapper(taskId => taskId === 'a553' ? 'toolu_agent' : null);
  restarted.map(call('toolu_send2', 'SendMessage'));
  assert.equal((restarted.map(task('task_started', 'toolu_send2'))[0] as { nativeId?: string } | undefined)?.nativeId, 'toolu_agent');
  // A shell in the background is not a subagent.
  assert.deepEqual(restarted.map(task('task_started', 'toolu_bash', { task_type: 'local_bash' })), []);
});

const result = (fields: Record<string, unknown>) => ({
  type: 'result', subtype: 'success', is_error: false, duration_ms: 1200, total_cost_usd: 0.01,
  usage: {}, modelUsage: {}, errors: [], terminal_reason: 'completed', ...fields
}) as unknown as SDKResultMessage;
const context = (fields: Partial<ResultContext> = {}): ResultContext =>
  ({ interrupted: false, steered: false, assistantError: null, usageLimit: null, ...fields });

test('a result ends the turn, and a failure says what kind it is', () => {
  assert.deepEqual(turnEnd(result({}), context()), { status: 'completed', failure: null });
  assert.equal(turnEnd(result({ terminal_reason: 'prompt_too_long' }), context())?.failure?.class, 'context_full');
  const limited = turnEnd(result({ is_error: true, result: 'You have hit your limit' }), context({
    assistantError: 'rate_limit', usageLimit: { resetAt: '2026-10-20T03:00:00.000Z' }
  }));
  assert.deepEqual(limited?.failure, {
    class: 'usage_limit', message: 'You have hit your limit', code: 'rate_limit', resetAt: '2026-10-20T03:00:00.000Z'
  });
  assert.equal(turnEnd(result({ is_error: true, result: '请登录' }), context({ assistantError: 'authentication_failed' }))?.failure?.class, 'auth');
  assert.equal(turnEnd(result({ subtype: 'error_during_execution', errors: ['boom'] }), context())?.failure?.message, 'boom');
});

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

test('a turn counts what the session totals grew by, per model, from zero after a reset', () => {
  const usage = (input: number, output: number, cost: number) =>
    ({ inputTokens: input, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: cost, webSearchRequests: 0, contextWindow: 0, maxOutputTokens: 0 }) as ModelUsage;
  const before = { opus: usage(100, 50, 1), haiku: usage(10, 5, 0.1) };
  const after = { opus: usage(160, 80, 1.5), haiku: usage(10, 5, 0.1), sonnet: usage(7, 3, 0.2) };
  assert.deepEqual(turnUsage(after, before).map(entry => [entry.model, entry.inputTokens, entry.outputTokens, entry.costUSD]), [
    ['opus', 60, 30, 0.5], ['sonnet', 7, 3, 0.2]
  ]);
  assert.deepEqual(turnUsage({ opus: usage(20, 10, 0.2) }, before).map(entry => entry.inputTokens), [20]);
});

test('compaction shows while it runs, and its boundary or a failure finishes it', () => {
  const mapper = new ClaudeMessageMapper();
  const status = (fields: Record<string, unknown>) => mapper.map(message({ type: 'system', subtype: 'status', uuid: 's', session_id: 'x', ...fields }));
  assert.deepEqual(status({ status: 'compacting' }), [{ type: 'item', nativeId: 'compaction:s', kind: 'compaction', status: 'running', data: {} }]);
  const [done] = mapper.map(message({ type: 'system', subtype: 'compact_boundary', uuid: 'b1', session_id: 'x', compact_metadata: { trigger: 'auto' } }));
  assert.deepEqual(done, { type: 'item', nativeId: 'compaction:s', kind: 'compaction', status: 'completed', data: { trigger: 'auto' } });
  assert.equal(mapper.lastEntryId, 'b1', '分支仍截在压缩点的记录上');
  status({ status: 'compacting', uuid: 's2' });
  assert.deepEqual(status({ status: null, compact_result: 'failed', compact_error: '上下文太短' }), [
    { type: 'item', nativeId: 'compaction:s2', kind: 'compaction', status: 'failed', data: { error: '上下文太短' } }
  ]);
  // A compaction command that failed still ends with a successful result, its words the answer
  // (2.1.318, the API out of reach); its turn is failed, so the Host can try again.
  assert.equal(mapper.compactionError, '上下文太短');
  const ended = turnEnd(result({ result: '上下文太短' }), context({ compactionError: mapper.compactionError }));
  assert.deepEqual(ended, { status: 'failed', failure: { class: 'provider', message: '上下文太短', code: 'compaction_failed' } });
  mapper.beginTurn();
  assert.equal(mapper.compactionError, null);
});

test('Claude Code’s default names the model it runs, which the list says it stands for', () => {
  const model = (value: string, displayName: string, description: string) => ({ value, displayName, description, supportsEffort: false });
  const init = {
    claude_code_version: '2.1.312', commands: [],
    models: [
      model('default', 'Default (recommended)', 'Opus 5.5 · Best for everyday, complex tasks'),
      model('opus', 'Opus 5.5', 'For complex work and everyday tasks'),
      model('sonnet', 'Sonnet 5.5', 'Most efficient for simpler tasks')
    ]
  } as unknown as Parameters<typeof describe>[0];
  assert.deepEqual(describe(init).models.map(entry => [entry.id, entry.runs]), [['default', 'opus'], ['opus', undefined], ['sonnet', undefined]]);
});

test('Claude Code’s commands it does not mark as its own are Skills', () => {
  const init = {
    claude_code_version: '2.1.318', models: [],
    commands: [
      { name: 'compact', description: 'Clear conversation history but keep a summary', argumentHint: '', builtin: true },
      { name: 'code-review', description: 'Review the current diff', argumentHint: '' }
    ]
  } as unknown as Parameters<typeof describe>[0];
  assert.deepEqual(describe(init).commands, [
    { name: 'compact', description: 'Clear conversation history but keep a summary' },
    { name: 'code-review', description: 'Review the current diff', skill: true }
  ]);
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

  // The user's effort for every model comes before a model's own default, which is not known here.
  const everywhere = { ...settings, effective: { ...settings.effective, effortLevel: 'medium' } };
  const withEverywhere = { ...query, getSettings: async () => everywhere };
  const all = await defaultEfforts(withEverywhere);
  assert.deepEqual([...all.efforts], [['default', 'xhigh'], ['sonnet', 'medium'], ['claude-fable-5-1', 'medium'], ['claude-fable-5', 'max']]);
});
