import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentDriver, AgentSession } from '../src/contracts/agents.ts';
import type { MachineHandlers, MachineInfo, MachineNetwork } from '../src/contracts/machines.ts';
import { serveRpc } from '../src/server/mcp.ts';
import { folderName, RemoteRunner } from '../src/server/remote-runner.ts';

/// The machine connections, by what the runner asks of them: the handlers it takes, and the events
/// a test sends.
function network(machines: MachineInfo[]) {
  let handlers: MachineHandlers = {};
  const listeners = new Map<string, ((machine: MachineInfo) => void)[]>();
  const machine: MachineNetwork = {
    id: 'here', name: '这台', list: () => machines, find: id => machines.find(entry => entry.id === id) ?? null,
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
    const driver = { id: 'claude-code', name: 'Claude Code', commands: async (cwd: string) => cwd } as unknown as AgentDriver;
    new RemoteRunner({ driver, dataDirectory: data, localAddress: () => null, machines: net.machine, log: () => undefined });
    const [one, two] = await Promise.all([net.call(first, 'commands', { cwd: '/Users/me/OrZen' }), net.call(second, 'commands', { cwd: '/Users/me/OrZen' })]);
    assert.notEqual(one, two);
    assert.equal(folderName('US'), 'US', '已有的英文名字目录不变');
    assert.notEqual(folderName('..'), '..');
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
    const driver = { id: 'claude-code', name: 'Claude Code', open: () => new Promise<AgentSession>(resolve => { opened = resolve; }) } as unknown as AgentDriver;
    new RemoteRunner({ driver, dataDirectory: data, localAddress: () => '127.0.0.1:1', machines: net.machine, log: () => undefined });
    const opening = net.call(peer, 'open', { ref: 'r1', conversationId: 'c1', nativeId: null, cwd: '/Users/me/OrZen', servers: [] });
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
      id: 'claude-code', name: 'Claude Code',
      open: async () => {
        running += 1;
        most = Math.max(most, running);
        return { nativeId: 'n1', canSteer: true, close: async () => { await new Promise(resolve => setTimeout(resolve, 50)); running -= 1; } } as unknown as AgentSession;
      }
    } as unknown as AgentDriver;
    new RemoteRunner({ driver, dataDirectory: data, localAddress: () => '127.0.0.1:1', machines: net.machine, log: () => undefined });
    const open = (ref: string) => net.call(peer, 'open', { ref, conversationId: 'c1', nativeId: 'n1', cwd: '/Users/me/OrZen', servers: [] });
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
