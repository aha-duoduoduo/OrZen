// End-to-end check that the limits follow the models' replies, with the real Claude Code (Haiku)
// and Codex in made-up conversations: the rings' numbers change with a reply, no account is asked
// for it, a Host that borrows this one's Claude Code gets them too, and `team_usage` tells of the
// turns. As a reply rarely changes a whole percent, what was read is set back first, in the test
// Host alone. Temporary data, a few cents.
//
//   node --disable-warning=ExperimentalWarning scripts/limits-e2e.ts
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { AgentDriver, AgentEvent, AgentSession, OpenSessionOptions, UsageLimits } from '../src/contracts/agents.ts';
import { ClaudeDriver } from '../src/agents/claude/driver.ts';
import { CodexDriver } from '../src/agents/codex/driver.ts';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { startHost, type Host } from '../src/app.ts';
import { limits } from '../src/extensions/limits/index.ts';
import { usage } from '../src/extensions/usage/index.ts';
import { hostVersion } from '../src/server/version.ts';
import { ownerKey, signedBy } from '../test/helpers.ts';
import { connect, e2eConfig, runE2E, step, turn, type Client } from './e2e-client.ts';

const SETTINGS = {
  'claude-code': { agent: 'claude-code', model: 'haiku', permissionMode: 'bypassPermissions' },
  codex: { agent: 'codex', model: process.env.E2E_CODEX_MODEL ?? 'gpt-6-luna', effort: 'low', permissionMode: 'read-only' }
};
/// Reads of each account, counted at the driver; what they gave is set back ten percent.
const reads: Record<string, number> = { 'claude-code': 0, codex: 0 };
let borrowing: Host | null = null;
/// How the Claude Code session was opened, for calling a tool as its agent would.
let opened: OpenSessionOptions | null = null;

function setBack<T extends AgentDriver>(driver: T): T {
  const read = driver.limits!.bind(driver);
  driver.limits = async options => {
    reads[driver.id]! += 1;
    const limits = await read(options);
    for (const window of limits?.windows ?? []) if (!window.checkedAt) window.usedPercent = Math.max(0, window.usedPercent - 10);
    return limits;
  };
  return driver;
}

const pushes = (client: Pick<Client, 'pushed'>, agent: string) => client.pushed
  .filter(message => message.name === 'limits' && message.event === 'changed' && message.data.agent === agent).map(message => message.data.limits as UsageLimits);
const shown = (limits: UsageLimits) => limits.windows.map(window => `${window.label} ${window.usedPercent}%${window.checkedAt ? '（回复）' : ''}`).join('、');

await runE2E('limits', {
  start: async ({ root, project, token, log }) => {
    const environment = loginEnvironment();
    const claude = setBack(new ClaudeDriver({ executablePath: null, dataDirectory: join(root, 'a'), environment, log }));
    const codex = setBack(new CodexDriver({ executablePath: process.env.ORZEN_CODEX_PATH ?? null, environment, hostVersion: hostVersion(), log }));
    const open = claude.open.bind(claude);
    claude.open = (options: OpenSessionOptions, listener: (event: AgentEvent) => void): Promise<AgentSession> => { opened = options; return open(options, listener); };
    const runs = await startHost({ config: e2eConfig(join(root, 'a'), project, token, { hostName: 'e2e-mac' }), log, agents: [claude, codex], extensions: [limits(), usage()], remote: { runs: claude } });
    const driver = new RemoteDriver({ runner: 'e2e-mac', environment, log });
    borrowing = await startHost({ config: e2eConfig(join(root, 'b'), project, token, { hostName: 'e2e-borrows' }), log, agents: [driver], extensions: [limits(), usage()], remote: { uses: driver } });
    const owner = ownerKey();
    const time = new Date().toISOString();
    for (const [host, other, routes] of [[runs, borrowing, []], [borrowing, runs, [`ws://127.0.0.1:${runs.port}`]]] as const) {
      const state = host.machines.state();
      host.machines.enroll(owner.key, signedBy(owner.privateKey, { hostId: state.hostId, name: state.name, key: state.key, issuedAt: time }),
        [{ hostId: other.info.id, name: other.info.name, routes, updatedAt: time }]);
    }
    return runs;
  },
  steps: async ({ client, project, token }) => {
    const other = await connect(borrowing!.port, token);
    for (const agent of ['claude-code', 'codex'] as const) {
      step(`${agent}：额度随回复更新`);
      const read = (await client.call('limits.get', { agent })).agents[0].limits as UsageLimits;
      const borrowed = agent === 'claude-code' ? (await other.call('limits.get', { agent })).agents[0].limits as UsageLimits : null;
      if (borrowed) assert.equal(borrowed.elsewhere, true);
      const asked = reads[agent]!;
      const before = pushes(client, agent).length;
      console.log(`  查到：${shown(read)}，查询 ${asked} 次`);
      await turn(client, { create: { ...SETTINGS[agent], kind: 'project', cwd: project }, text: 'Reply with the single word PEBBLE.' });
      const told = await client.until(() => pushes(client, agent)[before], '回复带回的额度');
      console.log(`  回复后推送：${shown(told)}`);
      assert.ok(told.windows.some(window => window.checkedAt), '回复带了的窗口');
      assert.equal(told.checkedAt, read.checkedAt, '查询的时间不变');
      assert.deepEqual(told.windows.filter(window => !window.checkedAt), read.windows.filter(window => !told.windows.find(entry => entry.id === window.id)?.checkedAt), '没带的不变');
      assert.deepEqual([told.account, told.resets], [read.account, read.resets]);
      assert.equal(reads[agent], asked, '没有多查一次');
      if (borrowed) {
        const there = await other.until(() => pushes(other, agent).at(-1)?.windows.some(window => window.checkedAt) && pushes(other, agent).at(-1), '借用的主机也收到');
        assert.deepEqual([there.windows, there.account], [told.windows, told.account]);
        console.log('  借用的主机收到同一个账号的同样数字');
      }
    }
    step('team_usage');
    const server = opened!.mcpServers.find(entry => entry.name === 'orzen') as { url: string };
    const response = await fetch(server.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'team_usage', arguments: {} } }) });
    const text = (await response.json() as { result: { content: { text: string }[] } }).result.content[0]!.text;
    console.log(text.replace(/^/gm, '  '));
    assert.match(text, /Codex/);
    other.socket.close();
  },
  cleanup: () => borrowing?.close()
});
