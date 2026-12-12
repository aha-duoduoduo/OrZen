// End-to-end check that a conversation never runs in two processes, whatever way its Host goes
// (docs/host-updates.md): the real agents on this machine each run a long command in a made-up
// conversation, under the real launcher on a temporary runtime (e2e-launcher.ts); a second Host
// here has its Claude Code run by that one, and an app connects again the moment it is cut off.
// The Host is updated while they work, then killed. Each time the turns go on by themselves, and
// ten times a second the conversation's agent processes are counted, by the conversation in their
// environment. Prints how long the Host took to close. A few cents.
//
//   node --disable-warning=ExperimentalWarning scripts/restart-e2e.ts [claude-code codex pi antigravity]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { loginEnvironment } from '../src/agents/login-environment.ts';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { startHost } from '../src/app.ts';
import { automation } from '../src/extensions/automation/index.ts';
import { ownerKey, signedBy } from '../test/helpers.ts';
import { connect, e2eConfig, step, type Client } from './e2e-client.ts';
import { startLauncher } from './e2e-launcher.ts';

const asked = process.argv.slice(2);
const AGENTS = asked.length ? asked : ['claude-code', 'codex', 'pi', 'antigravity'];
const MODELS: Record<string, string | undefined> = { 'claude-code': 'haiku', pi: process.env.E2E_PI_MODEL ?? 'XAPI/deepseek-v4.1-flash', antigravity: process.env.E2E_AGY_MODEL };
const MODES: Record<string, string> = { codex: 'full-access', pi: 'default' };
/// What an agent's own process is called with, apart from the programs it runs in turn.
const PROGRAMS: Record<string, RegExp> = { 'claude-code': /claude .*--output-format/, codex: /codex.* app-server/, pi: /^pi\s*$/, antigravity: /\bagy\b.* acp/ };
/// A long command of one conversation's own. Claude Code refuses a bare `sleep` (2.1.345).
const command = (word: string) => `node -e 'setTimeout(() => {}, 240000)' ${word}`;

const launched = await startLauncher('restart', {
  environment: { ORZEN_DISABLED_EXTENSIONS: 'ucu,tunnel,keep-awake,titles', ORZEN_ONLY_AGENTS: [...new Set(['claude-code', ...AGENTS])].join(',') },
  // An update waits ten minutes for the turns running here to end.
  edits: [['src/server/updates.ts', 'const QUIET_WAIT_MS = 10 * 60_000;', 'const QUIET_WAIT_MS = 2_000;']]
});
const project = join(launched.temporary, 'project');
mkdirSync(project);

interface Process { pid: number; parent: number; text: string }
/// Every process of the user's, its command followed by its environment.
const processes = (): Process[] => execFileSync('/bin/ps', ['eww', '-axo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\n').flatMap(line => { const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line); return match ? [{ pid: Number(match[1]), parent: Number(match[2]), text: match[3]! }] : []; });

interface Watched { name: string; agent: string; word: string; marker: string; client: () => Client; id: string; most: number; seen: Set<number> }
const watched: Watched[] = [];
/// Its agent's processes now. Codex has one for all its conversations, known by the Host's data
/// folder. Pi names its process `pi`, which hides its environment: it is known as a child of the Host.
function running({ agent, marker, seen }: Watched, all = processes()): number[] {
  const hosts = events('launcher.child.started').map(entry => entry.pid);
  const own = all.filter(entry => PROGRAMS[agent]!.test(entry.text) && (agent === 'pi' ? hosts.includes(entry.parent) || seen.has(entry.pid) : entry.text.includes(marker)));
  return own.filter(entry => !own.some(other => other.pid === entry.parent)).map(entry => entry.pid);
}
const counting = setInterval(() => {
  const all = processes();
  for (const entry of watched) {
    const pids = running(entry, all);
    entry.most = Math.max(entry.most, pids.length);
    for (const pid of pids) entry.seen.add(pid);
  }
}, 100);

/// An app that connects again as soon as it is cut off.
const app = { socket: null as WebSocket | null, left: false };
const stay = () => {
  if (app.left) return;
  const socket = app.socket = new WebSocket(`ws://127.0.0.1:${launched.port}/v2/socket`, { headers: { authorization: `Bearer ${launched.token}` } });
  socket.on('error', () => undefined);
  socket.on('close', () => setTimeout(stay, 20));
};

const events = (name: string) => launched.lines.filter(line => line.includes(`"event":"${name}"`)).map(line => JSON.parse(line) as Record<string, any>);
const at = (entry: Record<string, any>) => Date.parse(entry.time);
const until = async (check: () => boolean, label: string, timeoutMs = 180_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise(resolve => setTimeout(resolve, 250));
  }
};
/// Every conversation's agent runs its command.
const working = async () => {
  for (const { name, word } of watched) await until(() => processes().some(entry => entry.text.startsWith('node -e') && entry.text.includes(word)), `${name} 在运行命令`);
};
/// Every conversation goes on by itself, in a process that was not there before; whether its agent
/// runs the command again is its own affair.
const resumed = async (before: Map<string, Set<number>>) => {
  for (const entry of watched) await until(() => running(entry).some(pid => !before.get(entry.name)!.has(pid)), `${entry.name} 接着做`);
  await new Promise(resolve => setTimeout(resolve, 5_000));
};
const seen = () => new Map(watched.map(entry => [entry.name, new Set(entry.seen)]));
const report = () => {
  for (const { name, most, seen: pids } of watched) console.log(`  ${name}：先后 ${pids.size} 个进程（${[...pids].join('、')}），同时最多 ${most} 个`);
  for (const { name, most } of watched) assert.equal(most, 1, `${name} 同时有 ${most} 个进程`);
};

let { client } = await launched.reconnect(null);
const driver = new RemoteDriver({ runner: 'restart-e2e', environment: loginEnvironment(), log: () => undefined });
const second = await startHost({
  config: e2eConfig(join(launched.temporary, 'second'), project, launched.token, { hostName: 'second-e2e' }),
  log: () => undefined, agents: [driver], remote: { uses: driver }, extensions: [automation()]
});
const secondClient = await connect(second.port, launched.token);
try {
  const owner = ownerKey();
  const time = new Date().toISOString();
  const first = await client.call('machines.state');
  const here = second.machines.state();
  const certificate = (state: { hostId: string; name: string; key: string }) => signedBy(owner.privateKey, { hostId: state.hostId, name: state.name, key: state.key, issuedAt: time });
  await client.call('machines.enroll', { owner: owner.key, certificate: certificate(first), machines: [{ hostId: here.hostId, name: here.name, routes: [], updatedAt: time }] });
  second.machines.enroll(owner.key, certificate(here), [{ hostId: first.hostId, name: first.name, routes: [`ws://127.0.0.1:${launched.port}`], updatedAt: time }]);
  stay();

  step('各家 Agent 各跑一条长命令，另一台主机的 Claude Code 也在这里运行');
  const start = async (name: string, agent: string, on: () => Client) => {
    const word = `job-${randomUUID().slice(0, 8)}`;
    const sent = await on().call('message.send', {
      requestId: randomUUID(), text: `Run exactly this shell command, in the foreground, and wait until it ends: ${command(word)}\nThen reply with the single word DONE.`,
      create: { agent, kind: 'project', cwd: project, ...(MODELS[agent] ? { model: MODELS[agent] } : {}), permissionMode: MODES[agent] ?? 'bypassPermissions' }
    });
    watched.push({ name, agent, word, id: sent.conversationId, client: on, most: 0, seen: new Set(), marker: agent === 'codex' ? `ORZEN_DATA_DIR=${launched.data}` : `ORZEN_CONVERSATION_ID=${sent.conversationId}` });
  };
  for (const agent of AGENTS) await start(agent, agent, () => client);
  await start('另一台主机的 claude-code', 'claude-code', () => secondClient);
  await working();
  report();

  step('都在运行时更新主机');
  let before = seen();
  launched.useVariant('kernel', [['src/app.ts', 'export const PROTOCOL_VERSION = 1;', 'export const PROTOCOL_VERSION = 1; // restart-e2e']]);
  const { id } = await launched.update(client);
  ({ client } = await launched.reconnect(id));
  const stopping = events('host.stopping')[0]!;
  const next = events('launcher.child.started')[1]!;
  console.log(`  关闭用了 ${at(next) - at(stopping)} 毫秒；没按时做完的步骤：${events('host.close.step.failed').map(entry => entry.step).join('、') || '无'}；关闭时才结束的进程 ${events('agent.process.stopped').length} 个`);
  assert.ok(at(next) - at(stopping) < 10_000);
  await resumed(before);
  report();

  step('强制结束主机');
  before = seen();
  client.socket.close();
  const alive = watched.flatMap(entry => running(entry));
  const killed = Date.now();
  process.kill(next.pid, 'SIGKILL');
  await until(() => events('launcher.child.started').length > 2, '启动器重新启动主机');
  ({ client } = await launched.reconnect(null));
  const ended = events('agent.leftover.ended');
  console.log(`  主机被结束时有 ${alive.length} 个 Agent 进程；新主机结束了 ${ended.length} 个（${ended.map(entry => `${entry.agent} ${entry.ms} 毫秒`).join('、')}），其余自己退出；${Date.now() - killed} 毫秒后恢复服务`);
  await resumed(before);
  report();
  console.log('\n✓ 全部通过');
} catch (error) {
  for (const entry of watched) {
    const { turns } = await entry.client().call('conversation.history', { id: entry.id, before: 1_000_000 }).catch(() => ({ turns: [] }));
    console.error(`${entry.name}：${turns.map((turn: Record<string, any>) => `${turn.status} ${turn.failure?.class ?? ''}`).join('；')}`);
  }
  console.error(launched.lines.filter(line => /launcher\.|host\.|agent\.|failed/.test(line)).slice(-40).join('\n').slice(0, 8_000));
  throw error;
} finally {
  app.left = true;
  app.socket?.terminate();
  // Their native sessions go with them.
  for (const entry of watched) {
    await entry.client().call('turn.interrupt', { conversationId: entry.id }).catch(() => undefined);
    await entry.client().call('conversation.delete', { id: entry.id }).catch(error => console.error(`  没有删掉 ${entry.name}：${error.message}`));
  }
  clearInterval(counting);
  secondClient.socket.close();
  client.socket.close();
  await second.close();
  await launched.stop();
}
