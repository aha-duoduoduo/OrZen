import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { AcpDriver } from '../src/agents/acp/driver.ts';
import { antigravityFlavor } from '../src/agents/acp/antigravity.ts';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { claudeCompactWindow } from '../src/agents/compaction.ts';
import { PiDriver } from '../src/agents/pi/driver.ts';
import type { Host } from '../src/app.ts';
import type { AgentDriver } from '../src/contracts/agents.ts';
import { idleCompaction } from '../src/extensions/idle-compaction/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { callTool, connect, FakeDriver, temporaryDirectory, testHost, waitFor, type FakeSession } from './helpers.ts';

// Where each agent's conversations compact, and which idle ones the Host compacts (docs/compaction.md).
// Wrong, nothing shows it: long contexts are read again or written into the cache anew, at a cost.

let directory: ReturnType<typeof temporaryDirectory>;
let host: Host | undefined;
let count = 0;

beforeEach(() => { directory = temporaryDirectory(); });
afterEach(async () => {
  await host?.close();
  host = undefined;
  directory.remove();
});

const agents = (): AgentDriver[] => {
  const environment = async () => ({});
  const log = () => undefined;
  const oldData = join(directory.path, 'agy-old');
  const modernData = join(directory.path, 'agy-modern');
  mkdirSync(join(oldData, 'acp'), { recursive: true });
  mkdirSync(join(modernData, 'acp'), { recursive: true });
  writeFileSync(join(oldData, 'acp', 'antigravity.json'), JSON.stringify({ info: { configOptions: [], modes: null, commands: [], version: '1.5.31' } }));
  writeFileSync(join(modernData, 'acp', 'antigravity.json'), JSON.stringify({ info: { configOptions: [], modes: null, commands: [], version: '1.6.4' } }));
  return [
    new ClaudeDriver({ executablePath: null, dataDirectory: directory.path, environment, log }),
    new CodexDriver({ executablePath: null, environment, hostVersion: '0.0.0', log }),
    new PiDriver({ executablePath: null, environment, log }),
    new AcpDriver({ id: 'antigravity', name: 'Antigravity', command: 'agy', args: ['acp'], env: {}, flavor: antigravityFlavor }, { environment, dataDirectory: oldData, hostVersion: '0.0.0', log }),
    new AcpDriver({ id: 'antigravity', name: 'Antigravity', command: 'agy', args: ['acp'], env: {}, flavor: antigravityFlavor }, { environment, dataDirectory: modernData, hostVersion: '0.0.0', log })
  ];
};

/// Sends, lets the turn end with this much context, and gives the conversation and its session.
async function turn(driver: FakeDriver, usedTokens: number, to: { conversationId?: string; parentId?: string } = {}): Promise<{ id: string; session: FakeSession }> {
  const { conversationId, parentId } = to;
  const text = `做第 ${++count} 件事`;
  const sent = await host!.service.send({
    requestId: crypto.randomUUID(), from: { kind: 'user' }, text,
    ...(conversationId ? { conversationId } : { create: { agent: driver.id, kind: 'project', cwd: directory.path, ...(parentId ? { parentId } : {}) } })
  });
  const session = await waitFor(() => driver.sessions.find(each => each.sent.at(-1)?.text === text));
  session.emit({ type: 'info', context: { usedTokens, maxTokens: 1_000_000 } });
  session.end();
  await waitFor(() => host!.store.turn(sent.turnId)?.status === 'completed');
  return { id: sent.conversationId, session };
}

test('where each agent compacts: a coordinator at 250,000, others where the agent\'s own settings or the user put it', async () => {
  // Stand-ins that say of themselves what the real agents do.
  const drivers = agents().map((real, index) => Object.assign(new FakeDriver(`${index}-${real.id}`), { capabilities: real.capabilities, options: real.options }));
  host = await testHost(directory.path, drivers, [relay()]);
  const app = await connect(host.port);
  const points: unknown[] = [];
  for (const driver of drivers) {
    const member = await turn(driver, 1_000);
    const lead = await turn(driver, 1_000);
    await callTool(lead.session, 'team_set_role', { role: '协调', coordinator: true });
    // Its session opened before it became the coordinator: the next turn opens one that compacts earlier.
    const coordinator = await turn(driver, 1_000, { conversationId: lead.id });
    const child = await turn(driver, 1_000, { parentId: lead.id });
    await app.call('conversation.update', { id: member.id, compactAt: 400_000 });
    const own = await turn(driver, 1_000, { conversationId: member.id });
    points.push([member, coordinator, child, own].map(({ session }) => session.options.compactAt));
    await callTool(coordinator.session, 'team_set_role', { role: '协调', coordinator: false });
  }
  app.socket.close();
  const told = [undefined, 250_000, undefined, 400_000];
  const never = [undefined, undefined, undefined, undefined];
  assert.deepEqual(points, [told, told, never, never, told]);
  // Claude Code compacts 33,000 below the window it is given, and takes 100,000 at least (2.1.318).
  assert.deepEqual([claudeCompactWindow(250_000), claudeCompactWindow(50_000)], [283_000, 100_000]);
});

test('an idle conversation is compacted only when it is large, still the last word, no subagent and its agent has usage left', async () => {
  assert.deepEqual(agents().map(agent => agent.capabilities.idleCompaction?.afterMs), [54 * 60_000, 150 * 60_000, undefined, undefined, undefined]);

  const idle = { idleCompaction: { afterMs: 1_500 } };
  const driver = Object.assign(new FakeDriver('fake'), { capabilities: idle });
  const nearLimit = Object.assign(new FakeDriver('near'), {
    capabilities: idle,
    usageLimits: { checkedAt: new Date().toISOString(), plan: null, windows: [{ id: 'five-hour', label: '5 小时', usedPercent: 95, resetsAt: null, windowMinutes: 300 }] }
  });
  const unknown = new FakeDriver('unknown');
  host = await testHost(directory.path, [driver, nearLimit, unknown], [idleCompaction()]);
  const compacted = ({ id }: { id: string }) => host!.store.conversationTurns(id).filter(entry => entry.input.text === '/compact').length;

  const small = await turn(driver, 199_999);
  const others = [small, await turn(driver, 300_000, { parentId: small.id }), await turn(nearLimit, 300_000), await turn(unknown, 300_000)];
  const busy = await turn(driver, 300_000);
  await host.service.send({ requestId: 'busy', from: { kind: 'user' }, conversationId: busy.id, text: '接着做' });
  others.push(busy);
  // Its wait began last, so the others' are over once it is compacted.
  const large = await turn(driver, 200_000);
  await waitFor(() => compacted(large) === 1);
  assert.deepEqual(others.map(compacted), others.map(() => 0));
});
