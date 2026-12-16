import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { AgentDriver, AgentProgram } from '../src/contracts/agents.ts';
import { lateAgent } from '../src/agents/late.ts';
import { agentUpdates } from '../src/extensions/agent-updates/index.ts';
import { AgentUpdater, nodeSatisfies } from '../src/extensions/agent-updates/updaters.ts';
import { FakeDriver, temporaryDirectory, testHost } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;

beforeEach(() => { directory = temporaryDirectory(); });
afterEach(() => { directory.remove(); });

/// An agent's program on a machine, as its adapter reaches it: `version` is the one there, null for
/// none. A version in `broken` does not start once installed, and 9.9.9 cannot be found.
function machine({ version = null as string | null, installable = true, broken = [] as string[], newest = async (): Promise<string | null> => '2.0.0' } = {}) {
  let current = version;
  const installs: string[] = [];
  const install = async (target: string) => {
    await new Promise(resolve => setTimeout(resolve, 5));
    if (target === '9.9.9') throw new Error('npm ERR! 找不到这个版本');
    installs.push(target);
    current = broken.includes(target) ? null : target;
  };
  const program: AgentProgram = {
    installable,
    version: async () => current,
    newest: async () => ({ version: await newest(), engines: '>=1.0.0' }),
    install,
    ...(installable ? { restore: install } : {})
  };
  return { program, installs, refuse: () => { program.install = async () => { throw new Error('更新被拒绝'); }; } };
}

function updater(program: AgentProgram, updated: string[], name = 'Pi') {
  return new AgentUpdater({ id: name, name, program }, { log: () => {}, updated: () => updated.push(name) });
}

async function settled(updater: AgentUpdater) {
  for (let tries = 0; tries < 200; tries += 1) {
    const status = await updater.status();
    if (status.state !== 'installing') return status;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('等待超时');
}

test('an agent goes on a machine without it, updates to the newest, and tells the driver', async () => {
  const updated: string[] = [];
  const pi = updater(machine().program, updated);
  const before = await pi.status();
  assert.deepEqual([before.version, before.latest, before.checked, before.runnable, before.installable, before.state], [null, '2.0.0', true, true, true, 'idle']);
  pi.start('1.0.0');
  assert.equal((await pi.status()).state, 'installing');
  assert.equal((await settled(pi)).version, '1.0.0');
  pi.start();
  assert.equal((await settled(pi)).version, '2.0.0');
  assert.deepEqual(updated, ['Pi', 'Pi']);
});

test('a version that does not start gives way to the old one, and a refusal is reported', async () => {
  const { program, installs } = machine({ version: '1.0.0', broken: ['2.0.0'] });
  const updated: string[] = [];
  const pi = updater(program, updated);
  pi.start();
  const after = await settled(pi);
  assert.equal(after.state, 'failed');
  assert.match(after.error!, /2\.0\.0 启动不了，已退回 1\.0\.0/);
  assert.equal(after.version, '1.0.0');
  assert.deepEqual(installs, ['2.0.0', '1.0.0']);
  pi.start('9.9.9');
  const refused = await settled(pi);
  assert.match(refused.error!, /找不到这个版本/);
  assert.equal(refused.version, '1.0.0', '装不上时不动原来的');
  assert.deepEqual(updated, [], '失败的不算更新');
});

test('an agent that needs signing in is not put on a machine without it, and its refusal is reported', async () => {
  const updated: string[] = [];
  const none = updater(machine({ installable: false }).program, updated, 'Codex');
  const status = await none.status();
  assert.deepEqual([status.version, status.installable], [null, false]);
  none.start();
  assert.match((await settled(none)).error!, /这台主机没有 Codex/);
  const there = machine({ version: '1.0.0', installable: false });
  there.refuse();
  const codex = updater(there.program, updated, 'Codex');
  codex.start();
  assert.match((await settled(codex)).error!, /更新被拒绝/);
  assert.deepEqual(updated, []);
});

test('an agent that cannot find out about new versions is not a failure, and offers nothing', async () => {
  const updated: string[] = [];
  const shut = updater(machine({ version: '1.0.0', installable: false, newest: async () => { throw new Error('fetch failed'); } }).program, updated, 'Claude Code');
  const status = await shut.status();
  assert.deepEqual([status.version, status.latest, status.checked, status.state, status.error], ['1.0.0', null, false, 'idle', null]);
  shut.start();
  assert.match((await settled(shut)).error!, /查不到 Claude Code 的最新版本/);
  assert.deepEqual(updated, []);
});

test('a version this Node cannot run is not installed by itself', () => {
  assert.equal(nodeSatisfies('22.23.4', '>=22.19.0'), true);
  assert.equal(nodeSatisfies('22.13.1', '>=22.19.0'), false);
  assert.equal(nodeSatisfies('24.0.0', '>=22.19.0'), true);
  assert.equal(nodeSatisfies('22.19.0', '>=22.19.0'), true);
  assert.equal(nodeSatisfies('22.13.1', null), true);
  assert.equal(nodeSatisfies('22.13.1', '^22'), true, '看不懂的写法不拦');
});

test('the Host passes an update on to the agent\'s driver, and says what it cannot update', async () => {
  const driver = Object.assign(new FakeDriver('pi'), { program: machine().program });
  let told = 0;
  driver.updated = () => { told += 1; };
  const host = await testHost(directory.path, [driver, new FakeDriver('elsewhere')], [agentUpdates()]);
  const call = (method: string, params: Record<string, unknown> = {}) => host.extensions.methods.get(`agent-updates.${method}`)!(params, { connectionId: null, user: { kind: 'user' } }) as any;
  assert.deepEqual((await call('status')).agents.map((agent: { id: string }) => agent.id), ['pi'], '没有更新办法的 Agent 不列出');
  await assert.rejects(() => call('install', { agent: 'elsewhere' }), /管不了/);
  await call('install', { agent: 'pi', version: '1.0.0' });
  for (let tries = 0; tries < 100 && !told; tries += 1) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(told, 1);
  await host.close();
});

test('late-loaded agents (Antigravity, OpenCode, DeepSeek) show up in status and can be updated once installed', async () => {
  let clock = 0;
  let installed: AgentDriver | null = null;
  let told = 0;
  const ready = Object.assign(new FakeDriver('antigravity'), { program: machine({ version: '1.5.29', installable: false, newest: async () => '1.5.32' }).program });
  ready.updated = () => { told += 1; };
  const lazy = lateAgent('antigravity', 'Antigravity', async () => installed, () => clock);
  const already = lateAgent('opencode', 'OpenCode', async () => Object.assign(new FakeDriver('opencode'), { program: machine({ version: '2.0.0', installable: false, newest: async () => '2.1.0' }).program }), () => clock);
  const host = await testHost(directory.path, [lazy, already], [agentUpdates()]);
  const call = (method: string, params: Record<string, unknown> = {}) => host.extensions.methods.get(`agent-updates.${method}`)!(params, { connectionId: null, user: { kind: 'user' } }) as any;

  // One already on disk when Host starts is discovered on the first status call even though lateAgent starts empty.
  const first = await call('status');
  assert.deepEqual(first.agents.map((agent: { id: string; version: string; latest: string }) => [agent.id, agent.version, agent.latest]), [['opencode', '2.0.0', '2.1.0']]);

  // One installed while Host is running shows up once the re-check window passes and can be updated.
  installed = ready;
  clock += 31_000;
  const second = await call('status');
  assert.deepEqual(second.agents.map((agent: { id: string; version: string; latest: string }) => [agent.id, agent.version, agent.latest]), [
    ['antigravity', '1.5.29', '1.5.32'],
    ['opencode', '2.0.0', '2.1.0']
  ]);
  await call('install', { agent: 'antigravity' });
  for (let tries = 0; tries < 100 && !told; tries += 1) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(told, 1);
  assert.equal((await call('status')).agents.find((agent: { id: string }) => agent.id === 'antigravity').version, '1.5.32');
  await host.close();
});
