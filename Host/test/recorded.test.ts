import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { AcpUpdateMapper } from '../src/agents/acp/mapping.ts';
import { ClaudeMessageMapper } from '../src/agents/claude/mapping.ts';
import { turnEnd, turnUsage } from '../src/agents/claude/turn-end.ts';
import type { CodexAppServer } from '../src/agents/codex/client.ts';
import { CodexSession } from '../src/agents/codex/session.ts';
import { PiEventMapper } from '../src/agents/pi/mapping.ts';
import type { AgentEvent, AgentItemEvent } from '../src/contracts/agents.ts';

// Real turns recorded by scripts/record-fixtures.ts: the agent writes note.txt after approval and
// answers. Replaying them checks the mappings against what the agents actually send.

const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8').trim().split('\n')
  .map(line => (JSON.parse(line) as { record: Record<string, any> }).record);

/// The latest report of each item, in the order items first appeared.
function items(events: readonly { type: string }[]): AgentItemEvent[] {
  const latest = new Map<string, AgentItemEvent>();
  for (const candidate of events) {
    if (candidate.type !== 'item') continue;
    const event = candidate as AgentItemEvent;
    const previous = latest.get(event.nativeId);
    latest.set(event.nativeId, { ...event, data: { ...previous?.data, ...event.data } });
  }
  return [...latest.values()];
}

test('a recorded Claude Code turn maps to a file change, an answer and per-model usage', () => {
  const mapper = new ClaudeMessageMapper();
  const events = fixture('claude-turn.jsonl').flatMap(record => mapper.map(record as SDKMessage));
  const mapped = items(events);
  const write = mapped.find(item => item.kind === 'file_change');
  assert.equal(write?.status, 'completed');
  assert.match(String((write?.data.changes as { path: string }[])[0]?.path), /note\.txt$/);
  assert.ok(mapped.some(item => item.kind === 'assistant' && item.status === 'completed' && String(item.data.text).trim()));
  assert.ok(events.some(event => event.type === 'delta'));
  const result = events.find(event => event.type === 'result') as { result: SDKResultMessage } | undefined;
  const end = turnEnd(result!.result, { interrupted: false, steered: false, assistantError: mapper.lastError, usageLimit: mapper.usageLimit() });
  assert.deepEqual(end, { status: 'completed', failure: null });
  const usage = turnUsage(result!.result.modelUsage, {});
  assert.ok(usage.length && usage.every(entry => entry.model && entry.outputTokens > 0));
  const chain = fixture('claude-turn.jsonl').filter(record => (record.type === 'assistant' || record.type === 'user') && !record.parent_tool_use_id && record.uuid);
  assert.equal(mapper.lastEntryId, chain.at(-1)?.uuid, '分支要用这一轮最后一条记录');
});

test('a recorded Codex turn maps to an approved command, an answer and the requests it took', async () => {
  const events: AgentEvent[] = [];
  const responses: unknown[] = [];
  const server = { alive: true, request: async () => ({}), respond: (_id: unknown, result: unknown) => responses.push(result), respondError: () => undefined };
  const records = fixture('codex-turn.jsonl');
  const threadId = String(records.find(record => record.method === 'thread/started')?.params.thread.id);
  const session = new CodexSession({
    threadId, cwd: '/tmp', server: server as unknown as CodexAppServer, emit: event => {
      events.push(event);
      if (event.type === 'request') event.respond({ decision: 'allow' });
    },
    log: () => undefined, onClose: () => undefined, threadModel: 'recorded', model: null, effort: null, fast: false, fastTier: async () => null,
    trustedServers: new Set(), usageLimitReset: async () => null
  });
  await session.send({ messageId: 'u1', text: 'x', attachments: [], context: [] });
  for (const record of records) {
    if ('id' in record) session.handleRequest({ id: record.id, method: record.method, params: record.params });
    else session.handleNotification(record.method, record.params);
  }
  const ended = await (async () => {
    for (;;) {
      const found = events.find(event => event.type === 'turnEnded');
      if (found?.type === 'turnEnded') return found;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  })();
  assert.equal(ended.status, 'completed');
  assert.ok((ended.usage?.[0]?.requests ?? 0) >= 1);
  assert.ok(ended.nativeTurnId);
  assert.deepEqual(responses, [{ decision: 'accept' }]);
  const mapped = items(events);
  assert.ok(mapped.some(item => item.kind === 'command' && item.status === 'completed'));
  assert.ok(mapped.some(item => item.kind === 'assistant' && item.status === 'completed' && String(item.data.text).trim()));
});

test('a recorded ACP turn maps to its tool call and streamed answer', () => {
  const mapper = new AcpUpdateMapper('s');
  const events = fixture('acp-turn.jsonl')
    .filter(record => record.sessionUpdate)
    .flatMap(record => mapper.map(record.sessionUpdate.update as SessionUpdate))
    .concat(mapper.finish());
  const mapped = items(events);
  const tool = mapped.find(item => item.kind !== 'assistant' && item.kind !== 'reasoning');
  assert.ok(tool && ['command', 'file_change'].includes(tool.kind), `工具条目：${tool?.kind}`);
  assert.equal(tool.status, 'completed');
  assert.ok(mapped.some(item => item.kind === 'assistant' && String(item.data.text).trim()));
});

test('a recorded Pi turn maps to its tools, its answer and usage by provider and model', () => {
  const mapper = new PiEventMapper('p');
  mapper.beginTurn();
  const records = fixture('pi-turn.jsonl');
  const events = records.flatMap(record => mapper.map(record));
  const mapped = items(events);
  assert.ok(mapped.some(item => item.kind === 'file_change' && item.status === 'completed'), `条目：${mapped.map(item => item.kind)}`);
  assert.ok(mapped.some(item => item.kind === 'assistant' && String(item.data.text).trim()));
  assert.ok(events.some(event => event.type === 'delta'));
  const ended = mapper.settled(records.find(record => record.type === 'agent_settled')!);
  assert.equal(ended.status, 'completed');
  assert.ok(ended.usage?.[0]?.model?.includes('/') && (ended.usage[0].requests ?? 0) >= 1);
});
