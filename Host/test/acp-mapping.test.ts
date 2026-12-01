import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { AcpUpdateMapper } from '../src/agents/acp/mapping.ts';

const update = (value: Record<string, unknown>) => value as unknown as SessionUpdate;

test('streamed text becomes one item that is completed with its full text when a tool call starts', () => {
  const mapper = new AcpUpdateMapper('s1');
  const events = [
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先看' } }),
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '我来' } }),
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '创建文件' } }),
    update({
      sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'Write hello.txt', kind: 'edit', status: 'pending',
      rawInput: { path: 'hello.txt' }, locations: [{ path: '/tmp/hello.txt' }]
    })
  ].flatMap(value => mapper.map(value));
  const items = events.filter(event => event.type === 'item');
  assert.deepEqual(items.map(event => event.type === 'item' && [event.nativeId, event.kind, event.status]), [
    ['s1:reasoning:0', 'reasoning', 'completed'],
    ['s1:assistant:1', 'assistant', 'completed'],
    ['s1:call_1', 'file_change', 'running']
  ]);
  assert.equal(items[1]?.type === 'item' && items[1].data.text, '我来创建文件');
  assert.deepEqual(items[2]?.type === 'item' && items[2].data.changes, [{ path: '/tmp/hello.txt', kind: 'update' }]);
  assert.equal(events.filter(event => event.type === 'delta').length, 3);
});

test('tools are named by their ACP kind, or by the Claude Code tool an agent wraps', () => {
  const mapper = new AcpUpdateMapper('s1');
  const [command] = mapper.map(update({ sessionUpdate: 'tool_call', toolCallId: 'c', title: 'Run ls', kind: 'execute', rawInput: { command: ['ls', '-la'] } }));
  assert.equal(command?.type === 'item' && command.data.command, 'ls -la');
  const [wrapped] = mapper.map(update({
    sessionUpdate: 'tool_call', toolCallId: 'w', title: 'Read a.ts', kind: 'read',
    rawInput: { file_path: '/a.ts' }, _meta: { claudeCode: { toolName: 'Read' } }
  }));
  assert.deepEqual(wrapped?.type === 'item' && [wrapped.kind, wrapped.data.tool, wrapped.data.path], ['search', 'Read', '/a.ts']);
  assert.equal(mapper.tool({ toolCallId: 'c' }).kind, 'command');
});

test('tool call updates keep what earlier reports said and collect the output', () => {
  const mapper = new AcpUpdateMapper('s1');
  mapper.map(update({ sessionUpdate: 'tool_call', toolCallId: 'call_1', title: 'ls', kind: 'execute', status: 'in_progress', rawInput: { command: 'ls' } }));
  const [progress] = mapper.map(update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }] }));
  assert.deepEqual(progress?.type === 'item' && [progress.kind, progress.status, progress.data.command, progress.data.output], ['command', 'running', 'ls', 'a.txt']);
  const [done] = mapper.map(update({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'failed', rawOutput: 'permission denied' }));
  assert.deepEqual(done?.type === 'item' && [done.status, done.data.output], ['failed', 'permission denied']);
});

test('plans, usage, mode and command updates are reported, and the open text closes at the end of the turn', () => {
  const mapper = new AcpUpdateMapper('s1');
  const [plan] = mapper.map(update({ sessionUpdate: 'plan', entries: [{ content: '读代码', status: 'completed', priority: 'high' }] }));
  assert.deepEqual(plan?.type === 'item' && [plan.kind, plan.data.entries], ['todo', [{ text: '读代码', status: 'completed' }]]);
  assert.deepEqual(mapper.map(update({ sessionUpdate: 'usage_update', used: 1200, size: 200000 })), [
    { type: 'info', context: { usedTokens: 1200, maxTokens: 200000 } }
  ]);
  assert.deepEqual(mapper.map(update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' })), [{ type: 'info', permissionMode: 'plan' }]);
  const [commands] = mapper.map(update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review', description: '审查' }] }));
  assert.deepEqual(commands, { type: 'commands', commands: [{ name: 'review', description: '审查' }] });
  mapper.map(update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }));
  assert.deepEqual(mapper.finish(), [{ type: 'item', nativeId: 's1:assistant:0', kind: 'assistant', status: 'completed', data: { text: '完成' } }]);
  assert.deepEqual(mapper.finish(), []);
});

test('a picture a tool writes into its text is left out of what it shows', () => {
  const mapper = new AcpUpdateMapper('s');
  const picture = `{"image":"data:image/png;base64,${'A'.repeat(4000)}"}`;
  const [event] = mapper.map({ sessionUpdate: 'tool_call', toolCallId: 't', title: 'Read', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: picture } }] });
  assert.equal(event?.type === 'item' && event.data.output, '{"image":"data:image/png;base64,…"}');
});
