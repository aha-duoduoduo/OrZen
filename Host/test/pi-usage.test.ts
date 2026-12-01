import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PiEventMapper } from '../src/agents/pi/mapping.ts';
import { guardUsage, type UsageApi } from '../src/agents/pi/extension/usage.ts';

const answer = (stopReason: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'message_end', message: { role: 'assistant', provider: 'XAPI', model: 'm', stopReason, content: [], usage: { output: 1 }, ...extra } });

test('a turn whose answer stopped at the output limit fails as cut off; one Pi retried into an answer does not', () => {
  const mapper = new PiEventMapper('p');
  mapper.beginTurn();
  mapper.map(answer('length'));
  const cut = mapper.settled({ type: 'agent_settled', aborted: false });
  assert.equal(cut.status, 'failed');
  assert.equal(cut.failure?.class, 'truncated');
  mapper.beginTurn();
  mapper.map(answer('error', { errorMessage: '503 overloaded' }));
  mapper.map(answer('stop'));
  assert.equal(mapper.settled({ type: 'agent_settled', aborted: false }).status, 'completed');
});

test('usage beyond the model\'s window is taken as none, as a response ends and in a session that kept one', async () => {
  const handlers = new Map<string, (event: any, context: any) => Promise<any>>();
  guardUsage({ on: (event: string, handler: any) => handlers.set(event, handler) } as UsageApi);
  const context = { model: { contextWindow: 1_048_576 } };
  const bogus = { role: 'assistant', usage: { input: 8_294_765, output: 512_453, cacheRead: 13_568, totalTokens: 8_820_786 } };
  const fine = { role: 'assistant', usage: { input: 40_000, output: 2_000, totalTokens: 42_000 } };
  const ended = await handlers.get('message_end')!({ message: bogus }, context);
  assert.equal(ended.message.usage.totalTokens, 0);
  assert.equal(ended.message.orzenImplausibleUsage.totalTokens, 8_820_786);
  assert.equal(await handlers.get('message_end')!({ message: fine }, context), undefined);
  const sent = await handlers.get('context')!({ messages: [{ role: 'user' }, bogus, fine] }, context);
  assert.deepEqual(sent.messages.map((message: any) => message.usage?.totalTokens), [undefined, 0, 42_000]);
  assert.equal(await handlers.get('context')!({ messages: [fine] }, context), undefined);
});
