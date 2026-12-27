import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentDriver, AgentSession } from '../src/contracts/agents.ts';
import type { MachineHandlers, MachineInfo, MachineNetwork } from '../src/contracts/machines.ts';
import { serveRpc } from '../src/server/mcp.ts';
import { RemoteRunner } from '../src/server/remote-runner.ts';
import { folderName } from '../src/server/borrow-folders.ts';
import { lateAgent } from '../src/agents/late.ts';

function network(machines: MachineInfo[]) {
  let handlers: MachineHandlers = {};
  const listeners = new Map<string, ((machine: MachineInfo) => void)[]>();
  const machine: MachineNetwork = {
    id: 'here', name: '这台', list: () => machines, find: id => machines.find(entry => entry.id === id) ?? null, named: id => machines.filter(entry => entry.id === id),
    ready: async () => true, call: async () => undefined as never, note: () => undefined, fetch: async () => new Response(),
    handle: (_namespace, given) => { handlers = given; return () => undefined; },
    on: (event, listener) => { listeners.set(event, [...listeners.get(event) ?? [], listener]); return () => undefined; }
  };
  return {
    machine,
    call: (from: MachineInfo, method: string, params: unknown) => handlers.call!(from, method, params) as Promise<any>,
    emit: (event: string, from: MachineInfo) => { for (const listener of listeners.get(event) ?? []) listener(from); }
  };
}

test('two machines whose names differ only in letters a folder cannot hold run in folders of their own', async () => {
  const data = mkdtempSync(join(tmpdir(), 'orzen-remote-'));
  try {
    const first = { id: 'h1', name: '书房电脑', online: true, source: false };
    const second = { id: 'h2', name: '客厅电脑', online: true, source: false };
    const net = network([first, second]);
    const driver = { id: 'claude-code', name: 'Claude Code', lends: true, commands: async (cwd: string) => cwd } as unknown as AgentDriver;
    new RemoteRunner({ drivers: [driver], dataDirectory: data, localAddress: () => null, machines: net.machine, log: () => undefined });
    const [one, two] = await Promise.all([net.call(first, 'commands', { agent: 'claude-code', args: ['/Users/me/OrZen'] }), net.call(second, 'commands', { agent: 'claude-code', args: ['/Users/me/OrZen'] })]);
    assert.notEqual(one, two);
    assert.equal(folderName('US'), 'US', '已有的英文名字目录不变');
    assert.notEqual(folderName('..'), '..');
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

/// A lending agent with one session in each of these folders, which notes what it deletes.
function sessionsIn(folders: Record<string, string>, deleted: string[]): AgentDriver {
  return {
    id: 'claude-code', name: 'Claude Code', lends: true, commands: async (cwd: string) => cwd, sessionMetadata: async () => ({}),
    listSessions: async ({ cwd }: { cwd?: string }) => Object.entries(folders).filter(([, folder]) => folder === cwd)
      .map(([nativeId, folder]) => ({ nativeId, title: '', cwd: folder, createdAt: null, updatedAt: null })),
    deleteSession: async (nativeId: string) => { deleted.push(nativeId); },
    moveSession: async (nativeId: string) => nativeId,
    // Asked without a folder, an agent reads this machine's own session of that id.
    readSession: async (nativeId: string, options?: { cwd?: string }) => ({ nativeId, title: '', cwd: options?.cwd ?? '/Users/me/OrZen', turns: [] })
  } as unknown as AgentDriver;
}

test('two machines of the same name borrowing from this one neither list, find, delete nor move each other\'s sessions', async () => {
  const data = mkdtempSync(join(tmpdir(), 'orzen-remote-'));
  try {
    const first = { id: 'h1', name: 'HK', online: true, source: false };
    const second = { id: 'h2', name: 'HK', online: true, source: false };
    const net = network([first, second]);
    const folders: Record<string, string> = {};
    const deleted: string[] = [];
    new RemoteRunner({ drivers: [sessionsIn(folders, deleted)], dataDirectory: data, localAddress: () => null, machines: net.machine, log: () => undefined });
    const ask = (from: MachineInfo, method: string, ...args: unknown[]) => net.call(from, method, { agent: 'claude-code', args });
    folders.s1 = await ask(first, 'commands', '/Users/me/OrZen');

    assert.deepEqual(await ask(second, 'listSessions', { limit: 10 }), []);
    assert.equal(await ask(second, 'sessionMetadata', 's1'), null);
    await assert.rejects(ask(second, 'readSession', 's1'), /没有这个会话/);
    await ask(second, 'deleteSession', 's1', '/Users/me/OrZen');
    await assert.rejects(ask(second, 'moveSession', 's1', '/Users/me/OrZen', '/Users/me/Other'));
    assert.deepEqual(deleted, []);
    assert.equal((await ask(first, 'listSessions', { limit: 10 })).length, 1);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test('a folder kept by a machine\'s name is only to go on with: a session in it is found, and not listed, deleted or moved', async () => {
  const data = mkdtempSync(join(tmpdir(), 'orzen-remote-'));
  try {
    mkdirSync(join(data, 'remote-workspaces', 'Study', 'f1'), { recursive: true });
    const deleted: string[] = [];
    const study = { id: 'h1', name: 'Study', online: true, source: false };
    const net = network([study]);
    new RemoteRunner({ drivers: [sessionsIn({ old: realpathSync(join(data, 'remote-workspaces', 'Study', 'f1')) }, deleted)], dataDirectory: data, localAddress: () => null, machines: net.machine, log: () => undefined });
    const ask = (method: string, ...args: unknown[]) => net.call(study, method, { agent: 'claude-code', args });

    assert.ok(await ask('sessionMetadata', 'old'), '续接时找得到');
    assert.deepEqual(await ask('listSessions', { limit: 10 }), []);
    assert.equal(await ask('deleteSession', 'old', '/Users/me/OrZen'), 'kept');
    await assert.rejects(ask('moveSession', 'old', '/Users/me/OrZen', '/Users/me/Other'), /只能续接/);
    assert.deepEqual(deleted, []);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test('a session that opens while its machine\'s Host restarts is closed, not left running', async () => {
  const data = mkdtempSync(join(tmpdir(), 'orzen-remote-'));
  try {
    const peer = { id: 'h1', name: 'US', online: true, source: false };
    const net = network([peer]);
    let opened!: (session: AgentSession) => void;
    let closed = 0;
    const session = { nativeId: 'n1', canSteer: true, close: async () => { closed += 1; } } as unknown as AgentSession;
    const driver = { id: 'claude-code', name: 'Claude Code', lends: true, open: () => new Promise<AgentSession>(resolve => { opened = resolve; }) } as unknown as AgentDriver;
    new RemoteRunner({ drivers: [driver], dataDirectory: data, localAddress: () => '127.0.0.1:1', machines: net.machine, log: () => undefined });
    const opening = net.call(peer, 'open', { agent: 'claude-code', ref: 'r1', conversationId: 'c1', nativeId: null, cwd: '/Users/me/OrZen', servers: [] });
    await new Promise(resolve => setImmediate(resolve));
    net.emit('restarted', peer);
    opened(session);
    await assert.rejects(opening, /重启/);
    assert.equal(closed, 1);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test('a session opened again after its machine\'s Host restarted waits for the last process to end', async () => {
  const data = mkdtempSync(join(tmpdir(), 'orzen-remote-'));
  try {
    const peer = { id: 'h1', name: 'US', online: true, source: false };
    const net = network([peer]);
    let running = 0;
    let most = 0;
    const driver = {
      id: 'claude-code', name: 'Claude Code', lends: true,
      open: async () => {
        running += 1;
        most = Math.max(most, running);
        return { nativeId: 'n1', canSteer: true, close: async () => { await new Promise(resolve => setTimeout(resolve, 50)); running -= 1; } } as unknown as AgentSession;
      }
    } as unknown as AgentDriver;
    new RemoteRunner({ drivers: [driver], dataDirectory: data, localAddress: () => '127.0.0.1:1', machines: net.machine, log: () => undefined });
    const open = (ref: string) => net.call(peer, 'open', { agent: 'claude-code', ref, conversationId: 'c1', nativeId: 'n1', cwd: '/Users/me/OrZen', servers: [] });
    await open('r1');
    net.emit('restarted', peer);
    await open('r2');
    assert.equal(most, 1);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test('a tool call the other machine fails is answered as an error, not as an empty stream', async () => {
  const server = createServer((request, response) => void serveRpc(request, response, async () => { throw new Error('那台主机断开了'); }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'Read', arguments: {} } })
    });
    const events = await response.text();
    const reply = JSON.parse(/data: (.+)/.exec(events)?.[1] ?? 'null') as { id: number; error?: { message: string } } | null;
    assert.equal(reply?.id, 7);
    assert.match(reply?.error?.message ?? '', /断开/);
  } finally {
    server.close();
  }
});

test('an agent looked for late is lent once found, also when installed after the host started; an older one than it lends from is not', async () => {
  const data = mkdtempSync(join(tmpdir(), 'orzen-remote-'));
  try {
    const peer = { id: 'h1', name: 'US', online: true, source: false };
    const net = network([peer]);
    let version = '2.6.4';
    const found = {
      id: 'opencode', name: 'OpenCode', capabilities: {}, get lends() { return version.startsWith('2.'); },
      status: async () => ({ id: 'opencode', name: 'OpenCode', available: true, reason: null, version, models: [], permissionModes: [], capabilities: {}, commands: [] }),
      open: async () => { throw new Error('unused'); }
    } as unknown as AgentDriver;
    let installed = false;
    let time = 0;
    const late = lateAgent('opencode', 'OpenCode', async () => installed ? found : null, () => time);
    new RemoteRunner({ drivers: [late], dataDirectory: data, localAddress: () => null, machines: net.machine, log: () => undefined });
    assert.equal((await net.call(peer, 'status', { agent: 'opencode' })).lendable, false);
    installed = true;
    time = 60_000;
    assert.equal((await net.call(peer, 'status', { agent: 'opencode' })).lendable, true);
    version = '1.19.6';
    assert.equal((await net.call(peer, 'status', { agent: 'opencode' })).lendable, false);
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});
