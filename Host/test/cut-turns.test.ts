import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { startHost, type Host } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import type { Item } from '../src/contracts/records.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { delegate } from '../src/extensions/delegate/index.ts';
import { relay } from '../src/extensions/relay/index.ts';
import { packageVersion } from '../src/server/version.ts';
import { callTool, enrollMachines, FakeDriver, machineConfig, temporaryDirectory, waitFor } from './helpers.ts';

const user = { kind: 'user' as const };
let directory: ReturnType<typeof temporaryDirectory>;
const hosts = new Set<Host>();

beforeEach(() => { directory = temporaryDirectory(); });
afterEach(async () => {
  for (const host of hosts) await host.close();
  hosts.clear();
  directory.remove();
});

async function machine(name: string, config?: Config) {
  const agent = new FakeDriver();
  const own = config ?? await machineConfig(join(directory.path, name), name);
  const host = await startHost({
    config: own, agents: [agent], extensions: [automation({ afterRestartMs: 2_000, followUpRecheckMs: 100 }), delegate(), relay()], log: () => undefined, version: packageVersion()
  });
  hosts.add(host);
  const start = (folder: string, text: string) => {
    const cwd = join(directory.path, folder);
    mkdirSync(cwd, { recursive: true });
    return host.service.send({ requestId: crypto.randomUUID(), from: user, create: { agent: 'fake', kind: 'project', cwd }, text });
  };
  const said = (text: string) => agent.sessions.find(session => session.sent.some(input => input.text === text))!;
  return { host, agent, config: own, start, said };
}

/// 2026-12-12 review: whoever waits for a turn a restart cut was told nothing while the conversation
/// had anything to go on with, and for good when that then did not happen.
test('who waits for a turn a restart cut always hears: here, on another machine, and as a task\'s parent', { timeout: 60_000 }, async () => {
  const a = await machine('A');
  let b = await machine('B');
  enrollMachines([a.host, b.host]);
  await waitFor(() => a.host.machines.find('B')?.online, 10_000);

  // Asked from another machine; archived before it goes on.
  const archived = await b.start('one', '第一个成员');
  b.agent.latest.end();
  const away = await a.start('away', '别处的协调');
  assert.equal((await callTool(a.agent.latest, 'conversation_send', { to: archived.conversationId, machine: 'B', text: '第一件事' })).isError, false);
  a.agent.latest.end();
  await waitFor(() => b.said('第一件事'));

  // Waits for the user, beside work in the background that does go on.
  const waiting = await b.start('two', '第二个成员');
  const member = b.agent.latest;
  member.emit({ type: 'item', nativeId: 't', kind: 'subagent', status: 'running', data: { description: '后台测试', background: true } });
  member.backgroundWork = true;
  member.end();
  const here = await b.start('three', '本机的协调');
  assert.equal((await callTool(b.agent.latest, 'conversation_send', { to: waiting.conversationId, text: '第二件事' })).isError, false);
  b.agent.latest.end();
  await waitFor(() => member.sent.some(input => input.text === '第二件事'));
  member.emit({ type: 'request', nativeId: 'r', respond: () => {}, data: { request: 'permission', action: 'command', tool: 'Bash', input: {}, canAllowForSession: false } });

  // A task the user asks something else of before it goes on.
  const parent = await b.start('four', '派任务的');
  assert.equal((await callTool(b.agent.latest, 'delegate_task', { prompt: '第三件事', title: '任务', wait: false })).isError, false);
  const child = b.host.store.children(parent.conversationId)[0]!;
  b.said('派任务的').end();
  await waitFor(() => b.said('第三件事'));

  await b.host.close();
  hosts.delete(b.host);
  b = await machine('B', b.config);
  await b.host.service.update(archived.conversationId, { archived: true });
  await b.host.service.send({ requestId: 'other', from: user, conversationId: child.id, text: '问个别的' });
  b.agent.latest.emit({ type: 'item', nativeId: 'o', kind: 'assistant', status: 'completed', data: { text: '别的答案' } });
  b.agent.latest.end();

  const heard = (host: Host, id: string) => host.store.conversationItems(id).filter(item => item.kind === 'user').map(item => String(item.data.text)).slice(1);
  const line = (host: Host, id: string, kind: string): Item => host.store.conversationItems(id).find(item => item.kind === kind)!;
  await waitFor(() => heard(a.host, away.conversationId).length && heard(b.host, here.conversationId).length && heard(b.host, parent.conversationId).length, 20_000);
  await new Promise(resolve => setTimeout(resolve, 500));
  for (const [host, id] of [[a.host, away.conversationId], [b.host, here.conversationId], [b.host, parent.conversationId]] as const) {
    const texts = heard(host, id);
    assert.equal(texts.length, 1, texts.join(' | '));
    assert.match(texts[0]!, /重启/);
    assert.doesNotMatch(texts[0]!, /别的答案/);
  }
  assert.equal(line(a.host, away.conversationId, 'x.relay.sent').status, 'failed');
  assert.equal(line(b.host, here.conversationId, 'x.relay.sent').status, 'failed');
  assert.equal(line(b.host, parent.conversationId, 'x.delegate.task').status, 'failed');
});
