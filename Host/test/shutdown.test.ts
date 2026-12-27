import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { WebSocket } from 'ws';
import { AgentProcesses } from '../src/agents/processes.ts';
import { RemoteDriver } from '../src/agents/remote/driver.ts';
import { startHost } from '../src/app.ts';
import { packageVersion } from '../src/server/version.ts';
import { connect, enrollMachines, FakeDriver, machineConfig, temporaryDirectory, TOKEN, waitFor } from './helpers.ts';

let directory: ReturnType<typeof temporaryDirectory>;

beforeEach(() => { directory = temporaryDirectory(); });
afterEach(() => directory.remove());

/// An app that connects again as soon as it is cut off, until `stop`; `opened` counts its connections.
function app(port: number) {
  const state = { opened: 0, stopped: false, socket: null as WebSocket | null };
  const open = () => {
    if (state.stopped) return;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/v2/socket`, { headers: { authorization: `Bearer ${TOKEN}` } });
    state.socket = socket;
    socket.on('open', () => { state.opened += 1; });
    socket.on('error', () => undefined);
    socket.on('close', () => setTimeout(open, 20));
  };
  open();
  return { state, stop: () => { state.stopped = true; state.socket?.terminate(); } };
}

/// 2026-12-12: the Mac's Host told its apps to go, waited two seconds for the Claude Code it ran
/// for another machine, and let the apps back in meanwhile. Their connections held its server open
/// until the launcher killed it after a minute, its own agents still running.
test('apps that connect again while the Host closes do not hold it open', { timeout: 20_000 }, async () => {
  const claude = new FakeDriver('claude-code');
  const config = await machineConfig(join(directory.path, 'runner'), 'Mac');
  const start = () => startHost({ config, agents: [claude], remote: { runs: [claude] }, log: () => undefined, version: packageVersion() });
  let runner = await start();
  const driver = new RemoteDriver({ agent: 'claude-code', name: 'Claude Code', environment: async () => process.env, log: () => undefined });
  const user = await startHost({ config: await machineConfig(join(directory.path, 'user'), 'HK'), agents: [driver], remote: { uses: [driver] }, log: () => undefined, version: packageVersion() });
  const apps = app(runner.port);
  const client = await connect(user.port);
  let closing: Promise<void> | null = null;
  try {
    enrollMachines([runner, user]);
    const sent = await client.call('message.send', { requestId: 'r1', create: { agent: 'claude-code', cwd: directory.path }, text: 'x' });
    const session = await waitFor(() => claude.sessions.find(entry => entry.sent.length));
    session.emit({ type: 'item', nativeId: 'a', kind: 'assistant', status: 'running', data: { text: '在做' } });
    await waitFor(() => user.store.turn(sent.turnId)?.firstOutputAt);
    session.close = () => new Promise(resolve => setTimeout(resolve, 500));
    await waitFor(() => apps.state.opened === 1);
    closing = runner.close();
    const closed = await Promise.race([closing.then(() => true), new Promise<false>(resolve => setTimeout(() => resolve(false), 5_000).unref())]);
    assert.ok(closed, '几秒内关完');
    assert.equal(apps.state.opened, 1, '关闭途中不再接受新连接');
    assert.equal(user.store.turn(sent.turnId)?.status, 'running', '那台主机等它回来');
    closing = null;
    runner = await start();
    const turn = await waitFor(() => { const now = user.store.turn(sent.turnId); return now?.status !== 'running' && now; }, 10_000);
    assert.equal(turn.failure?.class, 'host_restart', '回来后那一轮按重启中断，会自动接着做');
  } finally {
    apps.stop();
    client.socket.close();
    await (closing ?? runner.close());
    await user.close();
  }
});

test('the next Host ends the processes a killed one left, and no other that has one of their numbers', { timeout: 20_000 }, async () => {
  const folder = join(directory.path, 'agent-processes');
  const left = spawn('/bin/sh', ['-c', 'trap "" TERM; while :; do sleep 0.1; done'], { stdio: 'ignore' });
  const other = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
  try {
    new AgentProcesses(folder, () => undefined).track('claude-code', left);
    await waitFor(() => existsSync(join(folder, String(left.pid))));
    writeFileSync(join(folder, String(other.pid)), JSON.stringify({ agent: 'codex', start: 'Thu Jan  1 00:00:00 2026' }));
    const exited = new Promise(resolve => left.once('exit', (_code, signal) => resolve(signal)));
    await new AgentProcesses(folder, () => undefined).endLeftovers();
    assert.equal(await exited, 'SIGKILL', '不理会 SIGTERM 的也结束了');
    assert.equal(other.exitCode ?? other.signalCode, null, '编号被别的程序用上时不动它');
    assert.ok(!existsSync(join(folder, String(other.pid))));
  } finally {
    left.kill('SIGKILL');
    other.kill('SIGKILL');
  }
});

/// Commands run for a borrowed agent are in groups of their own and outlive a Host that is killed:
/// left running, they and what the agent then starts again would write the same files (2026-12-26).
test('a command group left by a killed Host is ended whole while its first process is the one noted, and else left alone', async () => {
  const folder = join(directory.path, 'agent-processes');
  const inGroup = (command: string) => spawn('/bin/sh', ['-c', command], { detached: true, stdio: 'ignore' });
  const alive = (child: ReturnType<typeof spawn>) => { try { return process.kill(-child.pid!, 0); } catch { return false; } };
  const ours = inGroup('sleep 60 & wait'), orphaned = inGroup('sleep 60 & sleep 0.5');
  try {
    const last = new AgentProcesses(folder, () => undefined);
    for (const child of [ours, orphaned]) last.trackGroup(child);
    await waitFor(() => [ours, orphaned].every(child => existsSync(join(folder, String(child.pid)))));
    await waitFor(() => orphaned.exitCode !== null);
    await new AgentProcesses(folder, () => undefined).endLeftovers();
    assert.ok(!alive(ours));
    assert.ok(alive(orphaned));
  } finally {
    for (const child of [ours, orphaned]) try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* ended */ }
  }
});
